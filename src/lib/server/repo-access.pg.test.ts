import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { FakeGithub, testAppKey } from './github-fake';

// The sync's Postgres half against a real database and a fake GitHub:
// migration 25, who is wanted (active members of the configured group with a
// link), the grant rows and their audit rows, the login written back to the
// member row, and the advisory lock that keeps two runs from overlapping.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
// Its own database: repo_grant and repo_sync are one table each, and other
// files that sync against the shared test database clear them while this one
// runs. A schema would not do: other files read the catalogs database-wide.
// The name is new on every run and only a database this run created is
// dropped, so a concurrent run or anything else on the server is never touched.
const DB = `repo_access_pg_${process.pid}_${randomBytes(4).toString('hex')}`;
let created = false;
const ownUrl = url ? Object.assign(new URL(url), { pathname: `/${DB}` }).toString() : null;
const pool = ownUrl ? new pg.Pool({ connectionString: ownUrl, max: 6 }) : null;
async function admin(sql: string) {
	const c = new pg.Client({ connectionString: url });
	await c.connect();
	try {
		await c.query(sql);
	} finally {
		await c.end();
	}
}

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values)
	}
});
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});
globalThis.fetch = (async () => {
	throw new Error('a test reached for the network');
}) as typeof fetch;

const { migrate } = await import('./migrations');
const { syncRepoAccess, pgRepoAccessStore, grantStateFor, repoAccessOverview } =
	await import('./repo-access');
const { createRepoClient } = await import('./github-app');

const KEY = testAppKey();
const APP_ID = '4242';
const CFG = { repo: 'example/skin', group: 'repo-access-test', permission: 'triage' as const };
let group = '';
let other = '';
let gh: FakeGithub;

const store = () => pgRepoAccessStore(pool as never);
const client = () =>
	createRepoClient({ appId: APP_ID, privateKey: KEY.privateKey }, CFG.repo, { fetch: gh.fetch });
const once = () => syncRepoAccess({ config: CFG, store: store(), client: client() });
// repo-access-triggers.pg.test.ts may hold the one sync lock on this database
// at the same moment, so a run that finds it held tries again.
async function sync() {
	for (let i = 0; i < 100; i++) {
		const r = await once();
		if (r?.outcome !== 'busy') return r;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail('the sync lock never came free');
}

async function groupNamed(slug: string) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $1)
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
		[slug]
	);
	return rows[0].id;
}

async function linked(
	groupId: string,
	email: string,
	id: number,
	login: string,
	status = 'active'
) {
	gh.user(id, login);
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, data, status, github_user_id, github_login)
		 VALUES ($1, $2, 'x', '{"name":"x"}', $3, $4, $5) RETURNING id`,
		[groupId, email, status, id, login]
	);
	// An approved request: since F3 a link alone is no longer wanted.
	await pool!.query(
		`INSERT INTO repo_access_request (member_id, github_user_id, state, decided_at, decided_by)
		 VALUES ($1, $2, 'approved', now(), 'system:repo-access')`,
		[rows[0].id, id]
	);
	return rows[0].id;
}

const grants = async () =>
	(
		await pool!.query(
			`SELECT github_user_id::text AS id, login, state, granted_at IS NOT NULL AS granted
			   FROM repo_grant ORDER BY github_user_id`
		)
	).rows;
const audits = async () =>
	(
		await pool!.query<{ action: string; meta: Record<string, unknown> }>(
			`SELECT action, meta FROM audit_event WHERE group_id = $1 AND action LIKE 'repo-access.%' ORDER BY id`,
			[group]
		)
	).rows;

before(async () => {
	if (!pool) return;
	await admin(`CREATE DATABASE ${DB}`);
	created = true;
	await migrate(pool);
	group = await groupNamed(CFG.group);
	other = await groupNamed('repo-access-other');
});

beforeEach(async () => {
	if (!pool) return;
	gh = new FakeGithub('example', 'skin', KEY.publicKey, APP_ID);
	await pool.query('DELETE FROM repo_grant');
	await pool.query('DELETE FROM repo_sync');
	for (const g of [group, other]) {
		await pool.query('DELETE FROM member WHERE group_id = $1', [g]);
		await pool.query('DELETE FROM audit_event WHERE group_id = $1', [g]);
	}
});

after(async () => {
	if (!pool) return;
	await pool.end();
	if (created) await admin(`DROP DATABASE ${DB} WITH (FORCE)`);
});

test(
	'pg R2: migration 25 creates repo_grant keyed by the GitHub id, holding invited or granted',
	opts,
	async () => {
		const { rows } = await pool!.query(
			`SELECT column_name, data_type, is_nullable FROM information_schema.columns
		  WHERE table_schema = current_schema() AND table_name = 'repo_grant'
		  ORDER BY ordinal_position`
		);
		assert.deepEqual(
			rows.map((r) => `${r.column_name} ${r.data_type} ${r.is_nullable}`),
			[
				'github_user_id bigint NO',
				'login text NO',
				'state text NO',
				'invited_at timestamp with time zone YES',
				'granted_at timestamp with time zone YES',
				'repo text NO',
				'revoked_at timestamp with time zone YES'
			]
		);
		await assert.rejects(
			pool!.query(
				`INSERT INTO repo_grant (github_user_id, login, state, repo) VALUES (1, 'a', 'admin', 'a/b')`
			),
			/check constraint/
		);
	}
);

test(
	'pg R3 R6: active linked members of the configured group are invited, recorded and audited',
	opts,
	async () => {
		const ada = await linked(group, 'ada@example.org', 9001, 'ada');
		await linked(group, 'gone@example.org', 9002, 'gone', 'removed');
		await pool!.query(
			`INSERT INTO member (group_id, email, name, data) VALUES ($1, 'nolink@example.org', 'x', '{}')`,
			[group]
		);
		await linked(other, 'elsewhere@example.org', 9003, 'elsewhere');

		const r = await sync();
		assert.equal(r?.outcome, 'ok');
		assert.deepEqual(r?.invited, ['ada']);
		assert.deepEqual(
			gh.calls.filter((c) => c.method === 'PUT'),
			[
				{
					method: 'PUT',
					path: '/repos/example/skin/collaborators/ada',
					body: { permission: 'triage' }
				}
			]
		);
		assert.deepEqual(await grants(), [
			{ id: '9001', login: 'ada', state: 'invited', granted: false }
		]);
		assert.deepEqual(
			(await audits()).map((a) => a.action),
			['repo-access.invited']
		);
		assert.equal(await grantStateFor(ada, CFG.repo), 'invited');
		const overview = await repoAccessOverview(group, CFG.repo);
		assert.deepEqual(
			overview.members.map((m) => [m.login, m.state]),
			[['ada', 'invited']]
		);
		assert.equal(overview.lastRun?.outcome, 'ok');
	}
);

test(
	'pg R3 R8: acceptance, then removal: granted, revoked, and the row deleted',
	opts,
	async () => {
		const ada = await linked(group, 'ada@example.org', 9001, 'ada');
		await sync();
		gh.accept(9001);
		await sync();
		assert.deepEqual(await grants(), [
			{ id: '9001', login: 'ada', state: 'granted', granted: true }
		]);
		assert.equal(await grantStateFor(ada, CFG.repo), 'granted');

		await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [ada]);
		const r = await sync();
		assert.deepEqual(r?.revoked, ['ada']);
		assert.deepEqual(await grants(), [], 'a removed member’s GitHub id was kept');
		assert.ok(!gh.collaborators.has(9001));
		assert.deepEqual(
			(await audits()).map((a) => a.action),
			['repo-access.invited', 'repo-access.accepted', 'repo-access.revoked']
		);
	}
);

test('pg R3: the member row’s login follows a rename on GitHub', opts, async () => {
	const ada = await linked(group, 'ada@example.org', 9001, 'ada');
	gh.collaborators.set(9001, { id: 9001, login: 'ada-renamed', role: 'admin' });
	await sync();
	const { rows } = await pool!.query(`SELECT github_login FROM member WHERE id = $1`, [ada]);
	assert.equal(rows[0].github_login, 'ada-renamed');
	assert.deepEqual(gh.writes(), [], 'an existing admin was called');
});

test('pg R4 R6: a failed read revokes nothing and records the failed run', opts, async () => {
	const ada = await linked(group, 'ada@example.org', 9001, 'ada');
	await sync();
	await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [ada]);
	gh.failRead = 'invitations';
	const r = await sync();
	assert.equal(r?.outcome, 'failed');
	assert.equal((await grants()).length, 1);
	assert.equal(gh.invitations.length, 1);
	assert.equal((await audits()).at(-1)?.action, 'repo-access.sync-failed');
	const { rows } = await pool!.query(`SELECT outcome, detail FROM repo_sync`);
	assert.equal(rows[0].outcome, 'failed');
	assert.match(rows[0].detail, /nothing was revoked/);
});

test(
	'pg R6: a sent invite stays audited when its recording rolls back and it is declined',
	opts,
	async () => {
		await linked(group, 'ada@example.org', 9001, 'ada');
		let injected = false;
		const faulty = pgRepoAccessStore({
			connect: async () => {
				const c = await pool!.connect();
				return {
					query: async (sql: string, values?: unknown[]) => {
						if (!injected && sql.includes('SET login = $2, invited_at = now()')) {
							injected = true;
							return c.query('SELECT 1/0');
						}
						return c.query(sql, values);
					},
					release: () => c.release()
				};
			}
		} as never);
		const r = await syncRepoAccess({ config: CFG, store: faulty, client: client() });
		assert.ok(injected);
		assert.equal(r?.outcome, 'failed');
		const invited = async () =>
			(await audits()).filter((a) => a.action === 'repo-access.invited').length;
		assert.equal(await invited(), 1, 'the invite GitHub made has no audit row');
		gh.invitations = [];
		assert.equal((await sync())?.outcome, 'ok');
		assert.equal(await invited(), 2, 'the declined invite and the re-invite are two events');
	}
);

test('pg R5 R8: two concurrent syncs do not overlap; the second answers busy', opts, async () => {
	await linked(group, 'ada@example.org', 9001, 'ada');
	let open!: () => void;
	gh.gate = new Promise<void>((r) => (open = r));
	const first = sync();
	// Let the first run take the lock and reach GitHub before the second starts.
	while (!gh.calls.length) await new Promise((r) => setTimeout(r, 5));
	const second = await once();
	assert.equal(second?.outcome, 'busy');
	open();
	gh.gate = null;
	const r = await first;
	assert.equal(r?.outcome, 'ok');
	assert.equal(gh.calls.filter((c) => c.method === 'PUT').length, 1);
	const third = await sync();
	assert.equal(third?.outcome, 'ok', 'the lock was not released');
});

// A reservation (a row whose invite's answer never arrived) becomes a grant
// only on an invitation this app's bot sent; anything else is someone else's.
// The invite lands, its answer is lost, and the read that would find it fails,
// so the run ends with the reservation and nothing recorded.
async function reserveWithLostAnswer() {
	const fetch = gh.fetch;
	let afterPut = false;
	gh.loseNextPutAnswer = true;
	gh.fetch = async (input, init) => {
		const url = new URL(typeof input === 'string' ? input : (input as Request).url);
		if (afterPut && url.pathname.endsWith('/invitations')) {
			return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
		}
		try {
			return await fetch(input, init);
		} finally {
			if (init?.method === 'PUT') afterPut = true;
		}
	};
	assert.equal((await sync())?.outcome, 'failed');
	gh.fetch = fetch;
	const { rows } = await pool!.query(`SELECT invited_at FROM repo_grant`);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].invited_at, null);
}
test(
	'pg R2 R3: a lost invite accepted before the next run is disowned, shown unmanaged and never removed',
	opts,
	async () => {
		const ada = await linked(group, 'ada@example.org', 9001, 'ada');
		await reserveWithLostAnswer();
		gh.accept(9001);
		assert.equal((await sync())?.outcome, 'ok');
		assert.deepEqual(await grants(), [], 'a collaborator alone made the reservation a grant');
		const seen = (await audits()).filter((a) => a.action === 'repo-access.grant-unconfirmed');
		assert.equal(seen.length, 1);
		assert.equal(seen[0].meta.seenAs, 'collaborator');
		assert.equal((await audits()).filter((a) => a.action === 'repo-access.invited').length, 0);
		const overview = await repoAccessOverview(group, CFG.repo);
		assert.equal(overview.members.find((m) => m.id === ada)?.unmanaged, true);

		await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [ada]);
		gh.calls.length = 0;
		assert.equal((await sync())?.outcome, 'ok');
		assert.deepEqual(gh.writes(), []);
		assert.ok(gh.collaborators.has(9001));
	}
);

test(
	'pg R2 R3: a reservation meeting an invitation an admin sent is dropped, not adopted',
	opts,
	async () => {
		await linked(group, 'ada@example.org', 9001, 'ada');
		await reserveWithLostAnswer();
		gh.invitations = [
			{ id: 5, invitee: { id: 9001, login: 'ada' }, expired: false, permission: 'pull' }
		];
		gh.calls.length = 0;
		assert.equal((await sync())?.outcome, 'ok');
		assert.deepEqual(await grants(), []);
		const seen = (await audits()).filter((a) => a.action === 'repo-access.grant-unconfirmed');
		assert.equal(seen[0]?.meta.seenAs, 'invitation');
		assert.deepEqual(gh.writes(), [], "the admin's invitation was touched");
	}
);

test(
	'pg R2 R4: an unreadable app identity keeps the reservation and holds every revoke',
	opts,
	async () => {
		await linked(group, 'ada@example.org', 9001, 'ada');
		const bob = await linked(group, 'bob@example.org', 9002, 'bob');
		await sync();
		gh.accept(9002);
		await sync();
		await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [bob]);
		await pool!.query(`UPDATE repo_grant SET invited_at = NULL WHERE github_user_id = 9001`);
		gh.failRead = 'app';
		gh.calls.length = 0;
		assert.equal((await sync())?.outcome, 'failed');
		assert.deepEqual(gh.writes(), [], 'a revoke ran after a failed read');
		assert.deepEqual(
			(await grants()).map((g) => g.id),
			['9001', '9002']
		);
		gh.failRead = null;
		assert.equal((await sync())?.outcome, 'ok');
		assert.equal((await grants()).find((g) => g.id === '9001')?.state, 'invited');
		assert.ok(!gh.collaborators.has(9002));
		const invited = (await audits()).filter((a) => a.action === 'repo-access.invited');
		assert.equal(
			invited.filter((a) => a.meta.githubUserId === '9001').length,
			1,
			'the adoption wrote a second audit for the same invitation'
		);
	}
);
