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


test('review R6: a landed invitation with a lost response is eventually audited exactly once', async () => {
  member(11, 'ada');
  gh.loseNextPutAnswer = true;
  assert.equal((await sync())?.outcome, 'failed');
  assert.equal(gh.invitations.length, 1);
  assert.equal((await sync())?.outcome, 'ok');
  assert.equal(store.actions().filter((a) => a === 'repo-access.invited').length, 1);
});

test('review R6: acceptance observed during removal is audited before revocation', async () => {
  member(11, 'ada');
  await sync();
  gh.accept(11);
  store.linked = [];
  await sync();
  assert.deepEqual(store.actions(), [
    'repo-access.invited', 'repo-access.accepted', 'repo-access.revoked'
  ]);
});

test('review R2 R3: a landed invite followed by HTTP 500 remains owned and is revoked', async () => {
  member(11, 'ada');
  const fetch = gh.fetch;
  let failAnswer = true;
  gh.fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === 'PUT' && failAnswer) {
      failAnswer = false;
      return new Response(JSON.stringify({ message: 'Internal Server Error' }), {
        status: 500, headers: { 'content-type': 'application/json' }
      });
    }
    return response;
  };
  assert.equal((await sync())?.outcome, 'failed');
  assert.equal(gh.invitations.length, 1);
  await sync();
  store.linked = [];
  await sync();
  assert.equal(gh.invitations.length, 0, 'removal left the feature invitation alive');
  assert.equal(store.grants.size, 0);
});

test('review R3: an admin added after the snapshot keeps their permission', async () => {
  member(11, 'ada');
  const fetch = gh.fetch;
  gh.fetch = async (input, init) => {
    const response = await fetch(input, init);
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    if (url.pathname === '/user/11') {
      gh.collaborators.set(11, { id: 11, login: 'ada', role: 'admin' });
    }
    return response;
  };
  await sync();
  assert.ok(
    gh.calls.some((c) => c.method === 'GET' && c.path === '/repos/example/skin/collaborators/ada/permission'),
    'no pre-invite re-read of the account'
  );
  assert.equal(gh.collaborators.get(11)?.role, 'admin');
  assert.equal(puts().length, 0);
  assert.equal(store.grants.size, 0);
});

test('review R7: pnpm test contains a repo access documentation contract test', async () => {
  const { readFileSync } = await import('node:fs');
  const tests = readFileSync(new URL('./repo-access.test.ts', import.meta.url), 'utf8');
  assert.match(tests,
    /test\('F2 R7: repo access documents App permissions, installation, private forks and limits'/,
    'R7 has no mapped documentation regression test in repo-access.test.ts');
});

test('review control: a database failure can escape after a successful GitHub revoke', async () => {
  member(11, 'ada');
  await sync();
  gh.accept(11);
  await sync();
  store.linked = [];
  const locked = store.locked.bind(store);
  const failAfterRevoke: Store = {
    locked: (fn) => locked((tx) => fn({ ...tx,
      drop: async () => { throw new Error('database write failed after revoke'); }
    }))
  };
  await assert.rejects(syncRepoAccess({ config: CFG, store: failAfterRevoke,
    client: createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, { fetch: gh.fetch })
  }), /database write failed after revoke/);
  assert.equal(gh.collaborators.has(11), false);
});

test('review R3: a login reassigned after lookup never invites a different GitHub id', async () => {
  member(11, 'ada');
  gh.user(99, 'someone');
  const fetch = gh.fetch;
  gh.fetch = async (input, init) => {
    const response = await fetch(input, init);
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    // After the pre-invite re-read, the last read before the PUT.
    if (url.pathname === '/repos/example/skin/collaborators/ada/permission') {
      gh.user(11, 'ada-renamed');
      gh.user(99, 'ada');
    }
    return response;
  };
  const r = await sync();
  assert.equal(puts().length, 1);
  assert.equal(gh.invited(99), undefined, 'the misdirected invitation was left standing');
  assert.ok(
    gh.calls.some((c) => c.method === 'DELETE' && /\/invitations\/\d+$/.test(c.path)),
    'the misdirected invitation was never canceled'
  );
  assert.ok(!store.grants.has('99'), 'a grant row names id 99');
  assert.ok(!store.grants.has('11'), 'a grant row names id 11 with no invitation behind it');
  const row = store.audits.find((a) => a.action === 'repo-access.invite-misdirected');
  assert.ok(row, 'no audit row for the misdirected invitation');
  assert.equal(row.meta?.githubUserId, '11');
  assert.equal(row.meta?.inviteeId, '99');
  assert.equal(row.meta?.canceled, true);
  assert.ok(logs.some((l) => l.event === 'repo-access.invite-misdirected'));
  assert.equal(r?.outcome, 'failed');
});
