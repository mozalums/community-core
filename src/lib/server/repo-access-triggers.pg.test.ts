import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';
// For its shared-fixture lock only: the syncs these triggers start take the
// sync lock, and a probe that runs one sync without retrying would read busy.
import './github-fake';

// The writes that change who should have repo access start a sync once they
// commit: an approval, a removal, a GitHub connect and a disconnect. The skin
// here turns repo access on for this file's group and the environment has no
// GitHub App, so every sync these start fails; each write must still succeed.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 6 }) : null;

const SLUG = 'repo-access-triggers';
const loaded = loadSkinDir(skinDir());
const on = {
	...loaded,
	skin: { ...loaded.skin, github_link: {}, repo_access: { repo: 'example/skin', group: SLUG } }
};
register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }`)
);
delete process.env.GITHUB_APP_ID;
delete process.env.GITHUB_APP_PRIVATE_KEY_B64;

// One ordered record of commits and of syncs taking their connection.
const timeline: string[] = [];
mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => ({
			connect: async () => {
				timeline.push('sync');
				return pool!.connect();
			}
		}),
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			try {
				await client.query('BEGIN');
				const out = await fn(client);
				await client.query('COMMIT');
				timeline.push('commit');
				return out;
			} catch (e) {
				await client.query('ROLLBACK');
				throw e;
			} finally {
				client.release();
			}
		}
	}
});
const errors: { event: string; ctx: Record<string, unknown> }[] = [];
const keep = (event: string, ctx: Record<string, unknown>) => errors.push({ event, ctx });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info: keep, warn() {}, error: keep } }
});
mock.module('$lib/server/groups', {
	namedExports: { resolveGroupAdmin: async () => false, getGroupBySlug: async () => GROUP }
});
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteSession: async () => {},
		deleteUserSessions: async () => 0,
		SESSION_COOKIE_NAME: 'session',
		SESSION_COOKIE_OPTIONS: { path: '/' }
	}
});

const { migrate } = await import('./migrations');
const { approveRequest } = await import('./requests');
const { linkGithub, unlinkGithub } = await import('./github-link-store');
const { removeMember } = await import('./member-removal');

const GROUP = { id: '', slug: SLUG, name: 'Triggers', landingMd: null, status: 'active' };
const ADA = { subject: 'email:ada@example.org', email: 'ada@example.org' };
const ACTOR = { actorSubject: ADA.subject, actorEmail: ADA.email };

// The sync runs after the write returns, so wait for it to end: failed, for
// want of the App, or busy, when repo-access.pg.test.ts holds the shared lock.
async function syncEndedFor(reason: string): Promise<void> {
	const ended = new Set(['repo-access.sync-error', 'repo-access.busy']);
	for (let i = 0; i < 500; i++) {
		if (errors.some((e) => ended.has(e.event) && e.ctx.reason === reason)) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`no sync ran for ${reason}: ${JSON.stringify(errors)}`);
}

async function member(email: string) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, ident_subject, name, data)
		 VALUES ($1, $2, $3, 'x', '{"name":"x"}') RETURNING id`,
		[GROUP.id, email, `email:${email}`]
	);
	return rows[0].id;
}

before(async () => {
	if (!pool) return;
	await migrate(pool);
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $1)
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
		[SLUG]
	);
	GROUP.id = rows[0].id;
});

beforeEach(async () => {
	timeline.length = 0;
	errors.length = 0;
	if (!pool) return;
	await pool.query('DELETE FROM member WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM access_request WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM audit_event WHERE group_id = $1', [GROUP.id]);
});

after(async () => {
	await new Promise((r) => setTimeout(r, 50));
	await pool?.end();
});

test(
	'pg R5: an approval starts a sync after it commits, and the sync failing does not fail it',
	opts,
	async () => {
		const { rows } = await pool!.query<{ id: string }>(
			`INSERT INTO access_request (group_id, email, name, data, status)
		 VALUES ($1, 'new@example.org', 'New', '{"name":"New"}', 'pending') RETURNING id`,
			[GROUP.id]
		);
		const approved = await approveRequest(GROUP as never, rows[0].id, ACTOR);
		assert.equal(approved?.email, 'new@example.org');
		await syncEndedFor('request-approved');
		assert.deepEqual(timeline.slice(0, 2), ['commit', 'sync']);
		const { rowCount } = await pool!.query(
			`SELECT 1 FROM member WHERE group_id = $1 AND email = 'new@example.org'`,
			[GROUP.id]
		);
		assert.equal(rowCount, 1);
	}
);

test(
	'pg R5: a GitHub connect and a disconnect each start a sync after they commit',
	opts,
	async () => {
		const id = await member(ADA.email);
		const input = { group: GROUP, memberId: id, owner: ADA, actor: ACTOR };
		assert.equal(await linkGithub({ ...input, account: { id: '31337', login: 'ada' } }), 'linked');
		await syncEndedFor('github-connected');
		assert.deepEqual(timeline.slice(0, 2), ['commit', 'sync']);

		timeline.length = 0;
		assert.equal(await unlinkGithub(input), true);
		await syncEndedFor('github-disconnected');
		assert.deepEqual(timeline.slice(0, 2), ['commit', 'sync']);
	}
);

test(
	'pg R5: a removal starts a sync once its cleanup has committed, and still succeeds',
	opts,
	async () => {
		const id = await member(ADA.email);
		const out = await removeMember(GROUP as never, id, ADA as never, 'sid');
		assert.equal(out.ok, true);
		await syncEndedFor('member-removed');
		const syncAt = timeline.indexOf('sync');
		assert.ok(
			syncAt > 0 && timeline.slice(0, syncAt).filter((t) => t === 'commit').length === 2,
			timeline.join(',')
		);
	}
);
