import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';

import { migrate } from './migrations';
import { DEFAULT_FIELD_SCHEMA } from './field-schema';
import { DEFAULT_CAST, PERSONAS, resetDataIn, seedPersonasIn } from './personas';

// The personas against a real, fully migrated schema of their own, since the
// reset empties every table in the schema it runs in.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };

const SCHEMA = `e59_${randomBytes(4).toString('hex')}`;
let pool: pg.Pool;
let group = { id: '', slug: 'personas' };

before(async () => {
	if (!url) return;
	// Migration 1 installs database-wide extensions in the first schema on the
	// path. Migrating public first, under the engine's lock, puts them there; a
	// private schema that owned them would take them with it on DROP ... CASCADE
	// and leave every other suite without citext.
	const shared = new pg.Pool({ connectionString: url, max: 1 });
	await migrate(shared);
	await shared.end();
	const admin = new pg.Client({ connectionString: url });
	await admin.connect();
	await admin.query(`CREATE SCHEMA ${SCHEMA}`);
	await admin.end();
	pool = new pg.Pool({ connectionString: url, max: 2, options: `-c search_path=${SCHEMA},public` });
	await migrate(pool);
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, 'Personas') RETURNING id`,
		[group.slug]
	);
	group = { ...group, id: rows[0].id };
});

after(async () => {
	await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
	await pool?.end();
});

async function seed() {
	const c = await pool.connect();
	try {
		await c.query('BEGIN');
		await seedPersonasIn(c, group, { recordPrivateValues: false });
		await c.query('COMMIT');
	} finally {
		c.release();
	}
}

async function state() {
	const q = async (sql: string) => (await pool.query(sql, [group.id])).rows;
	return {
		members: await q(
			`SELECT email::text, status, data, private_data FROM member WHERE group_id = $1 ORDER BY email`
		),
		requests: await q(
			`SELECT email::text, status FROM access_request WHERE group_id = $1 ORDER BY email`
		),
		admins: await q(`SELECT ident_subject, email::text FROM group_admin WHERE group_id = $1`),
		audits: (await q(`SELECT count(*)::int AS n FROM audit_event WHERE group_id = $1`))[0].n
	};
}

test(
	'E59 R2: seeding personas twice leaves one row per persona and writes nothing new',
	opts,
	async () => {
		await seed();
		const first = await state();
		await seed();
		const second = await state();
		assert.deepEqual(second, first);

		const members = PERSONAS.filter((p) => p.kind === 'member')
			.map((p) => p.email)
			.sort();
		assert.deepEqual(
			first.members.map((m) => m.email),
			members
		);
		assert.ok(first.members.every((m) => m.status === 'active'));
		const only = (role: string) => PERSONAS.filter((p) => p.role === role).map((p) => p.email);
		assert.deepEqual(first.requests, [{ email: only('pending-request')[0], status: 'pending' }]);
		assert.deepEqual(first.admins, [
			{ ident_subject: 'email:admin@example.test', email: 'admin@example.test' }
		]);
		assert.ok(!first.members.some((m) => only('non-member').includes(m.email)));

		// What landed for the cast: no photo, and private values visibly invented.
		const photo = DEFAULT_FIELD_SCHEMA.filter((f) => f.role === 'avatar').map((f) => f.key);
		const cast = new Set(DEFAULT_CAST.map((p) => p.email));
		const privateKeys = DEFAULT_FIELD_SCHEMA.filter(
			(f) => f.visibility === 'private' && !f.options
		);
		for (const m of first.members.filter((m) => cast.has(m.email))) {
			for (const key of photo) {
				assert.ok(!m.data?.[key] && !m.private_data?.[key], `${m.email} has a photo`);
			}
			for (const f of privateKeys) {
				const v = m.private_data?.[f.key] ?? m.data?.[f.key];
				if (v === undefined || v === '' || f.role === 'avatar' || f.type === 'email') continue;
				assert.match(JSON.stringify(v), /example/i, `${m.email} ${f.key}`);
			}
		}
	}
);

test('E59 R2: a re-seed puts back what a tester changed', opts, async () => {
	const before = await state();
	await pool.query(
		`UPDATE member SET data = '{}'::jsonb, private_data = '{}'::jsonb, status = 'removed'
		  WHERE group_id = $1 AND email = 'larry-wall@example.test'`,
		[group.id]
	);
	await pool.query(`DELETE FROM group_admin WHERE group_id = $1`, [group.id]);
	await pool.query(
		`INSERT INTO member (group_id, email) VALUES ($1, 'christine-peterson@example.test')`,
		[group.id]
	);
	await seed();
	const after = await state();
	assert.deepEqual(after.members, before.members);
	assert.deepEqual(after.admins, before.admins);
});

test('E59 R3: the reset empties this schema and keeps its migration history', opts, async () => {
	const c = await pool.connect();
	try {
		const tables = await resetDataIn(c);
		assert.ok(tables.includes('member') && tables.includes('audit_event'));
		assert.ok(!tables.includes('schema_migrations'));
	} finally {
		c.release();
	}
	assert.equal((await pool.query(`SELECT count(*)::int AS n FROM member`)).rows[0].n, 0);
	assert.ok((await pool.query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n > 0);
});
