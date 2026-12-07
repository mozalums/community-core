import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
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
const pool = url ? new pg.Pool({ connectionString: url, max: 6 }) : null;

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
const CFG = { repo: 'example/skin', group: 'repo-access-review4', permission: 'triage' as const };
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
	await pool?.end();
});


type FaultPlan = {
  matches: (sql: string) => boolean;
  injected: boolean;
};

function failingOnce(plan: FaultPlan) {
  return pgRepoAccessStore({
    connect: async () => {
      const c = await pool!.connect();
      return {
        query: async (sql: string, values?: unknown[]) => {
          if (!plan.injected && plan.matches(sql)) {
            plan.injected = true;
            return c.query('SELECT 1/0');
          }
          return c.query(sql, values);
        },
        release: () => c.release()
      };
    }
  } as never);
}

for (const limitAs of ['rate', 'invitations'] as const) {
  test(`review4 R2 R3: a ${limitAs}-refused invite cannot claim a later hand-added collaborator after cleanup rollback`, opts, async () => {
    const ada = await linked(group, 'ada@example.org', 9001, 'ada');
    gh.invitesLeft = 0;
    gh.limitAs = limitAs;
    const fault: FaultPlan = { injected: false, matches: sql => sql.startsWith('DELETE FROM repo_grant') };
    const r = await syncRepoAccess({ config: CFG, store: failingOnce(fault), client: client() });
    assert.ok(fault.injected);
    assert.equal(r?.outcome, 'failed');
    assert.equal(gh.invited(9001), undefined, 'GitHub refused; this feature granted nothing');
    assert.equal((await audits()).filter(a => a.action === 'repo-access.sync-failed').length, 1);

    // The previous run has ended. An admin grants access before the next snapshot.
    await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [ada]);
    gh.collaborators.set(9001, { id: 9001, login: 'ada', role: 'read' });
    gh.invitesLeft = Infinity;
    gh.calls.length = 0;
    assert.equal((await sync())?.outcome, 'ok');
    assert.equal(gh.collaborators.has(9001), true,
      'a failed reservation cleanup made later hand-added access belong to this feature');
    assert.deepEqual(gh.writes(), [], 'no feature-owned grant existed to revoke');
    assert.equal((await audits()).filter(a => a.action === 'repo-access.invited').length, 0,
      'a refused invite became a fictional successful invite in the audit');
    assert.deepEqual(await grants(), []);
  });
}

for (const disappears of [true, false]) {
  test(`review4 R6: an acceptance seen before rollback stays audited when access ${disappears ? 'disappears' : 'remains'}`, opts, async () => {
    const ada = await linked(group, 'ada@example.org', 9001, 'ada');
    await sync();
    gh.accept(9001);
    const fault: FaultPlan = { injected: false, matches: sql => sql.includes("SET login = $2, state = 'granted'") };
    await syncRepoAccess({ config: CFG, store: failingOnce(fault), client: client() }).catch(() => {});
    assert.ok(fault.injected);
    assert.equal((await audits()).filter(a => a.action === 'repo-access.sync-failed').length, 1);
    assert.equal((await repoAccessOverview(group, CFG.repo)).lastRun?.outcome, 'failed');
    await pool!.query('SELECT 1');

    if (disappears) {
      gh.collaborators.delete(9001);
      await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [ada]);
    }
    assert.equal((await sync())?.outcome, 'ok');
    assert.equal((await sync())?.outcome, 'ok');
    const accepted = (await audits()).filter(a => a.action === 'repo-access.accepted');
    assert.equal(accepted.length, 1,
      'the acceptance this run already observed vanished from the audit after rollback');
    assert.equal(accepted[0].meta.githubUserId, '9001');
    assert.equal(accepted[0].meta.repo, CFG.repo);
  });
}
