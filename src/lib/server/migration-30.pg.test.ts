import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, mock, test } from 'node:test';
import pg from 'pg';

// Migration 30 against real Postgres, applied to a database at version 29 that
// already holds admin grants. Each case builds that database in a schema of its
// own inside one transaction and rolls it back.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
after(async () => {
	await pool?.end();
});

let current: pg.PoolClient | null = null;
mock.module('$lib/server/postgres', {
	namedExports: {
		query: (text: string, values?: unknown[]) => current!.query(text, values)
	}
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});

const { MIGRATIONS } = await import('./migrations');
const { groupRole, isGroupAdmin } = await import('./groups');
const m30 = MIGRATIONS.find((m) => m.version === 30)!;

async function atVersion29<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool!.connect();
	const schema = `m30_${randomBytes(4).toString('hex')}`;
	try {
		await c.query('BEGIN');
		// The engine's own lock key: other suites run migrate() concurrently, and
		// migration 1's CREATE EXTENSION races theirs without it.
		await c.query('SELECT pg_advisory_xact_lock(4607001)');
		await c.query(`CREATE SCHEMA ${schema}`);
		await c.query(`SET LOCAL search_path TO ${schema}, public`);
		for (const m of MIGRATIONS.filter((x) => x.version <= 29)) await c.query(m.sql);
		current = c;
		return await fn(c);
	} finally {
		current = null;
		await c.query('ROLLBACK');
		c.release();
	}
}

async function seed(c: pg.PoolClient): Promise<string> {
	const g = await c.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ('m30', 'M30') RETURNING id`
	);
	const groupId = g.rows[0].id;
	await c.query(
		`INSERT INTO group_admin (group_id, ident_subject, email)
		 VALUES ($1, 'email:ada@example.org', 'ada@example.org'),
		        ($1, 'email:bob@example.org', NULL),
		        ($1, 'oidc:legacy-subject', 'legacy@example.org')`,
		[groupId]
	);
	return groupId;
}

test('migration 30 is the newest, and names group_admin_role', () => {
	assert.equal(m30?.name, 'group_admin_role');
	assert.equal(Math.max(...MIGRATIONS.map((m) => m.version)), 30);
});

test('pg: every grant that existed before migration 30 reads as admin after it', opts, async () => {
	await atVersion29(async (c) => {
		const groupId = await seed(c);
		const before = await c.query(
			`SELECT 1 FROM information_schema.columns
			  WHERE table_schema = current_schema() AND table_name = 'group_admin' AND column_name = 'role'`
		);
		assert.equal(before.rows.length, 0, 'the v29 schema already had a role column');

		await c.query(m30.sql);

		const { rows } = await c.query<{ ident_subject: string; role: string }>(
			`SELECT ident_subject, role FROM group_admin WHERE group_id = $1 ORDER BY 1`,
			[groupId]
		);
		assert.deepEqual(rows, [
			{ ident_subject: 'email:ada@example.org', role: 'admin' },
			{ ident_subject: 'email:bob@example.org', role: 'admin' },
			{ ident_subject: 'oidc:legacy-subject', role: 'admin' }
		]);
		for (const r of rows) {
			assert.equal(await groupRole(groupId, r.ident_subject), 'admin');
			assert.equal(await isGroupAdmin(groupId, r.ident_subject), true);
		}
	});
});

test(
	'pg: the role column is NOT NULL, defaults to admin, and takes only the two roles',
	opts,
	async () => {
		await atVersion29(async (c) => {
			const groupId = await seed(c);
			await c.query(m30.sql);
			// Idempotent, as every migration here is.
			await c.query(m30.sql);

			await c.query(
				`INSERT INTO group_admin (group_id, ident_subject, email, role)
			 VALUES ($1, 'email:mod@example.org', 'mod@example.org', 'moderator')`,
				[groupId]
			);
			assert.equal(await groupRole(groupId, 'email:mod@example.org'), 'moderator');
			assert.equal(await isGroupAdmin(groupId, 'email:mod@example.org'), false);

			for (const bad of ['owner', 'Admin', null]) {
				await c.query('SAVEPOINT bad');
				await assert.rejects(
					c.query(`UPDATE group_admin SET role = $2 WHERE group_id = $1`, [groupId, bad]),
					/group_admin_role_check|null value in column "role"/
				);
				await c.query('ROLLBACK TO SAVEPOINT bad');
			}
		});
	}
);
