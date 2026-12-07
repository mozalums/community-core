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

const { syncRepoAccess, requestRepoSync, repoAccessConfig, failureAction, REPO_ACCESS } =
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
			lastOutcome: async () => (this.last?.outcome ?? null) as never,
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
const notices: import('./repo-access').FailureNotice[] = [];
const sync = () =>
	syncRepoAccess({
		config: CFG,
		store,
		notify: async (n) => void notices.push(n),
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
	notices.length = 0;
});

test('R3 R8: a new member is invited with the configured permission, recorded and audited', async () => {
	member(11, 'ada');
	const r = await sync();
	assert.equal(r?.outcome, 'ok');
	assert.deepEqual(r?.invited, ['ada']);
	assert.deepEqual(puts(), [
		{ method: 'PUT', path: '/repos/example/skin/collaborators/ada', body: { permission: 'pull' } }
	]);
	assert.deepEqual(store.grants.get('11'), { id: '11', login: 'ada', state: 'invited' });
	const a = store.audits[0];
	assert.equal(a.action, 'repo-access.invited');
	assert.equal(a.category, 'authz');
	assert.equal(a.actorSubject, 'system:repo-access');
	assert.deepEqual(a.meta, {
		repo: 'example/skin',
		githubUserId: '11',
		login: 'ada',
		permission: 'pull',
		memberId: 'm11',
		invitationId: 900
	});
});

test('R4 R8: an existing invitation is not re-sent', async () => {
	member(11, 'ada');
	await sync();
	gh.calls.length = 0;
	const r = await sync();
	assert.deepEqual(r?.invited, []);
	assert.deepEqual(gh.writes(), []);
	assert.equal(gh.invitations.length, 1);
});

test('R4 R8: an invitation that expired unaccepted is canceled and sent again', async () => {
	member(11, 'ada');
	await sync();
	const first = gh.invited(11)!;
	first.expired = true;
	gh.calls.length = 0;
	const r = await sync();
	assert.deepEqual(r?.invited, ['ada']);
	assert.deepEqual(
		gh.writes().map((c) => `${c.method} ${c.path}`),
		[
			`DELETE /repos/example/skin/invitations/${first.id}`,
			'PUT /repos/example/skin/collaborators/ada'
		]
	);
	assert.equal(gh.invited(11)?.expired, false);
	assert.equal(store.audits.at(-1)?.meta?.resent, true);
});

test('R3 R8: acceptance seen on GitHub moves the grant to granted', async () => {
	member(11, 'ada');
	await sync();
	gh.accept(11);
	const r = await sync();
	assert.deepEqual(r?.accepted, ['ada']);
	assert.equal(store.grants.get('11')?.state, 'granted');
	assert.equal(store.actions().at(-1), 'repo-access.accepted');
	assert.deepEqual(puts().length, 1, 'acceptance re-invited');
});

test('R3 R8: a removed member is revoked and their row deleted, collaborator or still invited', async () => {
	member(11, 'ada');
	member(12, 'bob');
	await sync();
	gh.accept(11);
	await sync();
	store.linked = [];
	const bobInvite = gh.invited(12)!.id;
	gh.calls.length = 0;
	const r = await sync();
	assert.deepEqual(r?.revoked.sort(), ['ada', 'bob']);
	assert.deepEqual(
		gh.writes().map((c) => `${c.method} ${c.path}`),
		[
			'DELETE /repos/example/skin/collaborators/ada',
			`DELETE /repos/example/skin/invitations/${bobInvite}`
		]
	);
	assert.equal(store.grants.size, 0, 'a revoked id was kept');
	assert.equal(gh.collaborators.size, 0);
	assert.equal(store.actions().filter((a) => a === 'repo-access.revoked').length, 2);
});

test('R3 R8: an admin collaborator who is also a linked member is never called with add-collaborator', async () => {
	member(11, 'maintainer');
	gh.collaborators.set(11, { id: 11, login: 'maintainer', role: 'admin' });
	const r = await sync();
	assert.deepEqual(puts(), []);
	assert.deepEqual(r?.invited, []);
	assert.equal(gh.collaborators.get(11)?.role, 'admin');
	assert.equal(store.grants.size, 0);
});

test('R3 R8: an org member of the owner is never invited', async () => {
	member(11, 'staff');
	gh.orgMembers.set(11, { id: 11, login: 'staff' });
	await sync();
	assert.deepEqual(puts(), []);
	assert.equal(store.grants.size, 0);
});

test('R3: a user-owned repo is refused before any invite or revoke, logged and audited', async () => {
	member(11, 'ada');
	await sync();
	gh.accept(11);
	await sync();
	store.linked = [];
	member(12, 'bob');
	gh.organization = false;
	gh.calls.length = 0;
	const r = await sync();
	assert.equal(r?.outcome, 'failed');
	assert.match(r?.detail ?? '', /organization-owned repositories only/);
	assert.deepEqual(gh.writes(), []);
	assert.ok(!gh.calls.some((c) => c.path.startsWith('/orgs/')));
	assert.ok(store.grants.has('11'), 'the refused run dropped a grant');
	assert.equal(gh.invited(12), undefined);
	assert.equal(store.actions().at(-1), 'repo-access.refused');
	assert.equal(store.audits.at(-1)?.meta?.reason, 'personal-repository');
	assert.equal(store.last?.outcome, 'failed');
	assert.ok(logs.some((l) => l.event === 'repo-access.refused' && l.level === 'error'));
});

test('R3 R8: a hand-added collaborator with no grant row is never removed', async () => {
	gh.collaborators.set(50, { id: 50, login: 'friend', role: 'read' });
	gh.invitations.push({
		id: 5,
		invitee: { id: 51, login: 'guest' },
		expired: false,
		permission: 'pull'
	});
	await sync();
	assert.deepEqual(gh.writes(), []);
	assert.ok(gh.collaborators.has(50));
	assert.equal(gh.invitations.length, 1);
});

test('R3: a grantee raised above triage or into the org since is left alone and the row dropped', async () => {
	member(11, 'ada');
	member(12, 'bob');
	await sync();
	gh.accept(11);
	gh.accept(12);
	await sync();
	gh.collaborators.get(11)!.role = 'maintain';
	gh.orgMembers.set(12, { id: 12, login: 'bob' });
	store.linked = [];
	gh.calls.length = 0;
	const r = await sync();
	assert.deepEqual(gh.writes(), []);
	assert.deepEqual(r?.revoked, []);
	assert.equal(store.grants.size, 0);
	assert.deepEqual(
		store.audits
			.filter((a) => a.action === 'repo-access.revoke-skipped')
			.map((a) => a.meta?.reason),
		['role maintain', 'org member']
	);
});

for (const read of ['installation', 'collaborators', 'invitations', 'org']) {
	test(`R4 R8: a failed ${read} read revokes nothing, invites nothing, and says why`, async () => {
		member(11, 'ada');
		await sync();
		gh.accept(11);
		await sync();
		store.linked = [{ memberId: 'm12', id: '12', login: 'bob' }];
		gh.user(12, 'bob');
		gh.failRead = read;
		gh.calls.length = 0;
		const r = await sync();
		assert.equal(r?.outcome, 'failed');
		assert.match(r?.detail ?? '', /nothing was revoked/);
		assert.deepEqual(gh.writes(), []);
		assert.ok(store.grants.has('11'), 'the grant was dropped on a failed read');
		assert.equal(store.actions().at(-1), 'repo-access.sync-failed');
		assert.equal(store.last?.outcome, 'failed');
		assert.ok(logs.some((l) => l.event === 'repo-access.sync-failed'));
	});
}

for (const limitAs of ['rate', 'invitations'] as const) {
	test(`R4 R8: a ${limitAs} limit stops that run's invites without error, and the next run continues`, async () => {
		for (const n of [11, 12, 13]) member(n, `m${n}`);
		gh.invitesLeft = 1;
		gh.limitAs = limitAs;
		const r = await sync();
		assert.equal(r?.outcome, 'limited');
		assert.deepEqual(r?.invited, ['m11']);
		assert.equal(puts().length, 2, 'invites went on past the limit');
		assert.ok(!store.grants.has('12'), 'a refused invite kept its row');
		assert.ok(!store.actions().includes('repo-access.sync-failed'));
		assert.ok(!logs.some((l) => l.level === 'error'));

		gh.invitesLeft = Infinity;
		const next = await sync();
		assert.equal(next?.outcome, 'ok');
		assert.deepEqual(next?.invited, ['m12', 'm13']);
	});
}

test('R3: an invite whose answer is lost keeps its row, so the next run neither re-sends nor orphans it', async () => {
	member(11, 'ada');
	gh.loseNextPutAnswer = true;
	const r = await sync();
	assert.equal(r?.outcome, 'failed');
	assert.equal(store.grants.get('11')?.state, 'invited');
	assert.equal(gh.invitations.length, 1);
	gh.calls.length = 0;
	await sync();
	assert.deepEqual(gh.writes(), [], 'the landed invitation was sent again');
	store.linked = [];
	await sync();
	assert.equal(gh.invitations.length, 0, 'the landed invitation was never revoked');
	assert.equal(store.grants.size, 0);
});

test('R3: the stored login follows a rename on GitHub, and the invite goes to the current login', async () => {
	member(11, 'old-name');
	gh.user(11, 'new-name');
	await sync();
	assert.equal(store.logins.get('11'), 'new-name');
	assert.equal(puts()[0].path, '/repos/example/skin/collaborators/new-name');
	gh.accept(11);
	gh.collaborators.get(11)!.login = 'newer';
	await sync();
	assert.equal(store.logins.get('11'), 'newer');
	assert.equal(store.grants.get('11')?.login, 'newer');
});

test('R5: a run that finds the lock held answers busy and touches nothing', async () => {
	member(11, 'ada');
	store.held = true;
	const r = await sync();
	assert.equal(r?.outcome, 'busy');
	assert.deepEqual(gh.calls, []);
});

test('R5: a requested sync that throws never reaches the caller, and requests fold into one more run', async () => {
	let runs = 0;
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	const fake = (async () => {
		runs += 1;
		if (runs === 1) await held;
		throw new Error('postgres went away');
	}) as typeof syncRepoAccess;
	assert.doesNotThrow(() => requestRepoSync('one', fake));
	requestRepoSync('two', fake);
	requestRepoSync('three', fake);
	release();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(runs, 2);
	assert.deepEqual(
		logs
			.filter((l) => l.event === 'repo-access.sync-error')
			.map((l) => (l.ctx as { reason: string }).reason),
		['one', 'three']
	);
});

test('R1: the app JWT is RS256-signed by @octokit/app and the installation token is minted from it', async () => {
	member(11, 'ada');
	await sync();
	const paths = gh.calls.map((c) => `${c.method} ${c.path}`);
	assert.equal(paths[0], 'GET /repos/example/skin/installation');
	assert.ok(paths.includes('POST /app/installations/77/access_tokens'));
	assert.deepEqual(store.actions(), ['repo-access.invited'], 'the fake refused the JWT');
});

test('R1: the private key never appears in a log line or an error', async () => {
	member(11, 'ada');
	gh.failRead = 'collaborators';
	await sync();
	const badKey = {
		appId: APP_ID,
		privateKey: KEY.privateKey.replace(/[A-Za-z]{8}\n/, 'AAAAAAAA\n')
	};
	const client = createRepoClient(badKey, CFG.repo, { fetch: gh.fetch });
	const err = await client.collaborators().catch((e: unknown) => e);
	assert.ok(err instanceof RepoCallError);
	const body = KEY.privateKey.split('\n')[1];
	const seen = JSON.stringify([logs, store.audits, store.last, String(err), (err as Error).stack]);
	assert.ok(!seen.includes(body), 'the key leaked');
	assert.ok(!seen.includes(KEY.b64.slice(0, 40)), 'the encoded key leaked');
	assert.equal((err as Error).cause, undefined);
});

test('R1: each GitHub call has a timeout', async () => {
	const hang: typeof fetch = (_i, init) =>
		new Promise((_, reject) =>
			init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
		);
	const client = createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, {
		fetch: hang,
		timeoutMs: 50
	});
	// AbortSignal.timeout's timer is unref'd; a server keeps the loop alive, a test must.
	const alive = setTimeout(() => {}, 5000);
	const started = Date.now();
	const err = await client.owner().catch((e: unknown) => e);
	clearTimeout(alive);
	assert.ok(err instanceof RepoCallError);
	assert.equal((err as InstanceType<typeof RepoCallError>).status, null);
	assert.ok(Date.now() - started < 2000);
});

test('R1: the App config names each missing variable and refuses a key that is not a PEM', () => {
	assert.throws(
		() => githubAppConfig({}),
		(e: Error) => e.message.includes(GITHUB_APP_ID) && e.message.includes(GITHUB_APP_KEY)
	);
	assert.throws(
		() => githubAppConfig({ [GITHUB_APP_ID]: '1' }),
		(e: Error) => e.message.includes(GITHUB_APP_KEY) && !e.message.includes(`${GITHUB_APP_ID} and`)
	);
	assert.throws(
		() => githubAppConfig({ [GITHUB_APP_ID]: '1', [GITHUB_APP_KEY]: 'bm90IGEga2V5' }),
		(e: Error) => /does not decode to a PEM/.test(e.message) && !e.message.includes('bm90IGEga2V5')
	);
	assert.deepEqual(githubAppConfig({ [GITHUB_APP_ID]: '1', [GITHUB_APP_KEY]: KEY.b64 }), {
		appId: '1',
		privateKey: KEY.privateKey
	});
});

test('R1: group defaults to site.default_group and permission to pull; the default skin has it off', () => {
	assert.deepEqual(repoAccessConfig({ repo: 'example/skin' }, 'example'), {
		repo: 'example/skin',
		group: 'example',
		permission: 'pull'
	});
	assert.deepEqual(
		repoAccessConfig({ repo: 'a/b', group: 'crew', permission: 'triage' }, 'example'),
		{ repo: 'a/b', group: 'crew', permission: 'triage' }
	);
	assert.equal(REPO_ACCESS, null);
});

test('F2 R7: repo access documents App permissions, installation, private forks and limits', async () => {
	const { readFileSync } = await import('node:fs');
	const doc = readFileSync(new URL('../../../docs/features.md', import.meta.url), 'utf8');
	const start = doc.indexOf('\n## Repo access\n');
	assert.ok(start >= 0, 'docs/features.md has no Repo access section');
	const end = doc.indexOf('\n## ', start + 1);
	const section = doc.slice(start, end < 0 ? undefined : end);
	for (const [what, pattern] of [
		['Administration read and write', /\*\*Administration\*\*, read and write/],
		['Organization Members read', /Organization permissions: \*\*Members\*\*, read/],
		['no other permission', /with these permissions and nothing else/],
		[
			'installation on the one repository',
			/Install it on the one repository only \("Only select repositories"\)/
		],
		['private forking', /\*\*Allow forking of private repositories\*\*/],
		['fork pull request workflows', /\*\*Run workflows from fork pull requests\*\*/],
		[
			'no secrets to forks',
			/\*\*Send secrets and variables to workflows from fork pull requests\*\* left off/
		],
		[
			'what the sync never does',
			/\*\*What the sync never does\.\*\* It never calls add-collaborator/
		],
		['never removes what it did not invite', /never removes or uninvites anyone it did not invite/],
		['the snapshot bound', /no create-only add-collaborator call and no conditional write/],
		['the pre-invite re-read', /collaborators\/\{username\}\/permission/],
		['the invitee id check', /cancels that invitation at once/]
	] as const) {
		assert.match(section, pattern, `the Repo access section no longer states ${what}`);
	}
});

for (const limitAs of ['rate', 'invitations'] as const) {
	test(`R4: a ${limitAs} limit during invites ${limitAs === 'rate' ? 'holds' : 'leaves'} that run's revokes`, async () => {
		member(11, 'ada');
		await sync();
		gh.accept(11);
		await sync();
		store.linked = [];
		member(12, 'bob');
		gh.invitesLeft = 0;
		gh.limitAs = limitAs;
		const r = await sync();
		assert.equal(r?.outcome, 'limited');
		assert.equal(gh.collaborators.has(11), limitAs === 'rate');
		assert.equal(store.grants.has('11'), limitAs === 'rate');
		gh.invitesLeft = Infinity;
		await sync();
		assert.equal(gh.collaborators.has(11), false, 'the next run never revoked');
		assert.equal(store.grants.has('11'), false);
	});
}

test('R6: a failing sync emails the operators once per failure streak, and again after a success', async () => {
	member(11, 'ada');
	gh.failRead = 'collaborators';
	assert.equal((await sync())!.outcome, 'failed');
	assert.equal((await sync())!.outcome, 'failed');
	assert.equal(notices.length, 1, 'a second failed run in a row sent another email');
	assert.equal(notices[0].repo, 'example/skin');
	assert.match(notices[0].detail, /collaborators answered 500/);
	assert.equal(notices[0].action.kind, 'wait');

	gh.failRead = null;
	assert.equal((await sync())!.outcome, 'ok');
	gh.failRead = 'collaborators';
	await sync();
	assert.equal(notices.length, 2, 'a new streak after a success sent no email');
});

test('R6: a failed email never changes the run’s outcome', async () => {
	member(11, 'ada');
	gh.failRead = 'collaborators';
	const r = await syncRepoAccess({
		config: CFG,
		store,
		notify: async () => {
			throw new Error('smtp down');
		},
		client: createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, {
			fetch: gh.fetch,
			timeoutMs: 2000
		})
	});
	assert.equal(r!.outcome, 'failed');
});

test('R6: every failure maps to one action on the site, never to the logs', () => {
	const cases: [string, string][] = [
		[
			"reading the repo's access failed, so nothing was revoked: GitHub collaborators answered 500",
			'wait'
		],
		[
			"reading the repo's access failed, so nothing was revoked: GitHub collaborators got no answer",
			'wait'
		],
		['the run stopped on a database error', 'wait'],
		[
			"reading the repo's access failed, so nothing was revoked: GitHub installation answered 401",
			'github-app'
		],
		[
			"reading the repo's access failed, so nothing was revoked: GitHub owner answered 404",
			'github-app'
		],
		['revoke ada: GitHub remove collaborator answered 403', 'github-app'],
		['GitHub invite answered 403 (rate or invitation limit)', 'wait'],
		[
			'repo_access supports organization-owned repositories only, and ada is a personal account',
			'config'
		],
		['no active group "example"', 'config'],
		['repo_grant holds grants made on old/skin, not the configured repo.', 'config']
	];
	for (const [detail, kind] of cases) {
		const a = failureAction(detail);
		assert.equal(a.kind, kind, detail);
		assert.doesNotMatch(a.text, /\blogs?\b/i, detail);
	}
	assert.match(failureAction('x').text, /Sync now/);
	assert.match(failureAction('GitHub owner answered 401').text, /GitHub App/);
});
