import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { FakeGithub, testAppKey } from './github-fake';

// The sync against a fake GitHub answered at the fetch layer, so the real
// client, @octokit/app's JWT and token minting included, runs end to end. The
// store is in memory here; repo-access.pg.test.ts runs the Postgres one.
// Nothing reaches the network: global fetch throws for the whole file.

const logs: { level: string; event: string; ctx: unknown }[] = [];
mock.module('$lib/server/log', {
	namedExports: {
		log: Object.fromEntries(
			['debug', 'info', 'warn', 'error'].map((level) => [
				level,
				(event: string, ctx: unknown) => logs.push({ level, event, ctx })
			])
		)
	}
});

globalThis.fetch = (async () => {
	throw new Error('a test reached for the network');
}) as typeof fetch;

const { syncRepoAccess, requestRepoSync, repoAccessConfig, REPO_ACCESS } =
	await import('./repo-access');
const { createRepoClient, githubAppConfig, RepoCallError, GITHUB_APP_ID, GITHUB_APP_KEY } =
	await import('./github-app');
type Store = import('./repo-access').RepoAccessStore;
type Grant = import('./repo-access').Grant;
type Linked = import('./repo-access').Linked;
type AuditEntry = import('./audit-core').AuditEntry;

const KEY = testAppKey();
const APP_ID = '4242';
const CFG = { repo: 'example/skin', group: 'example', permission: 'pull' as const };

// One community's state: members with a link, grant rows, audit rows, the
// logins written back to member rows, and the last run.
class MemoryStore implements Store {
	linked: (Linked & { status?: string })[] = [];
	grants = new Map<string, Grant>();
	audits: AuditEntry[] = [];
	logins = new Map<string, string>();
	last: { outcome: string; detail: string | null } | null = null;
	held = false;
	async locked<T>(fn: (tx: import('./repo-access').RepoAccessTx) => Promise<T>) {
		if (this.held) return 'busy' as const;
		this.held = true;
		try {
			return await fn(this.tx());
		} finally {
			this.held = false;
		}
	}
	private tx(): import('./repo-access').RepoAccessTx {
		const audit = (a: AuditEntry | null) => void (a && this.audits.push(a));
		return {
			group: async (slug) => (slug === 'example' ? { id: 'g1', slug } : null),
			linked: async () =>
				this.linked.filter((l) => (l.status ?? 'active') === 'active').map(({ status, ...l }) => l),
			grants: async () => [...this.grants.values()].map((g) => ({ ...g })),
			refreshLogins: async (users) => {
				for (const u of users) this.logins.set(u.id, u.login);
			},
			reserve: async (id, login) => void this.grants.set(id, { id, login, state: 'invited' }),
			confirmInvite: async (id, login, a) => {
				this.grants.set(id, { id, login, state: 'invited' });
				audit(a);
			},
			markGranted: async (id, login, a) => {
				this.grants.set(id, { id, login, state: 'granted' });
				audit(a);
			},
			drop: async (id, a) => {
				this.grants.delete(id);
				audit(a);
			},
			finish: async (outcome, detail, a) => {
				this.last = { outcome, detail };
				audit(a);
			}
		};
	}
	actions(): string[] {
		return this.audits.map((a) => a.action);
	}
}

let gh: FakeGithub;
let store: MemoryStore;
const sync = () =>
	syncRepoAccess({
		config: CFG,
		store,
		client: createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, {
			fetch: gh.fetch,
			timeoutMs: 2000
		})
	});
const puts = () => gh.calls.filter((c) => c.method === 'PUT');
const member = (n: number, login: string) => {
	gh.user(n, login);
	store.linked.push({ memberId: `m${n}`, id: String(n), login });
};

beforeEach(() => {
	gh = new FakeGithub('example', 'skin', KEY.publicKey, APP_ID);
	store = new MemoryStore();
	logs.length = 0;
});



for (const phase of ['permission', 'recovery'] as const) {
  test(`review2 R4: a failed ${phase} read prevents revoking a former member`, async () => {
    member(11, 'ada');
    await sync();
    gh.accept(11);
    await sync();
    store.linked = [];
    member(12, 'bob');
    const fetch = gh.fetch;
    let afterPut = false;
    gh.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : (input as Request).url);
      if ((phase === 'permission' && url.pathname.endsWith('/bob/permission')) ||
          (phase === 'recovery' && afterPut && url.pathname.endsWith('/invitations'))) {
        return new Response(JSON.stringify({ message: 'Server Error' }), {
          status: 500, headers: { 'content-type': 'application/json' }
        });
      }
      if (phase === 'recovery' && init?.method === 'PUT') {
        afterPut = true;
        await fetch(input, init);
        throw new TypeError('answer lost');
      }
      return fetch(input, init);
    };
    const r = await sync();
    assert.equal(r?.outcome, 'failed');
    assert.equal(gh.collaborators.has(11), true,
      'a failed actual-state read followed an already-applied revoke');
    assert.ok(store.grants.has('11'), 'the failed-read run discarded the revoke ledger');
    assert.deepEqual(r?.revoked, []);
  });
}

test('review2 R4: a rate-limited recovery read stops further invites', async () => {
  member(11, 'ada');
  member(12, 'bob');
  const fetch = gh.fetch;
  let firstPut = true;
  let recovering = false;
  gh.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    if (recovering && url.pathname.endsWith('/invitations')) {
      recovering = false;
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' }
      });
    }
    if (init?.method === 'PUT' && firstPut) {
      firstPut = false;
      recovering = true;
      await fetch(input, init);
      throw new TypeError('answer lost');
    }
    return fetch(input, init);
  };
  const r = await sync();
  assert.equal(puts().length, 1, 'the run invited another member after GitHub rate-limited its recovery read');
  assert.equal(gh.invited(12), undefined);
});


for (const permission of ['pull', 'triage'] as const) {
  test(`review2 R3: a personal repository never turns ${permission} into write access`, async () => {
    member(11, 'ada');
    gh.organization = false;
    const fetch = gh.fetch;
    gh.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method !== 'PUT' || response.status !== 201) return response;
      // Personal repositories only have write-capable collaborators; the
      // permission parameter applies only to organization repositories.
      gh.invited(11)!.permission = 'push';
      const data = await response.json();
      return new Response(JSON.stringify({ ...data, permissions: 'write' }), {
        status: 201, headers: { 'content-type': 'application/json' }
      });
    };
    await syncRepoAccess({ config: { ...CFG, permission }, store,
      client: createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, { fetch: gh.fetch })
    });
    assert.notEqual(gh.invited(11)?.permission, 'push',
      `${permission} configuration created a write-capable invitation on a personal repository`);
  });
}
