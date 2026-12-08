import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import { EVERY_ROLE_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// F4 against a real Postgres: the migration's backfill, the limit and the
// random draw as the showcase query applies them, and the admin action's save
// and audit row. Runs on the every-role field set because the default skin has
// no public-profile field and so nobody to show.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;

mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(EVERY_ROLE_FIELDS) });
mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			try {
				await client.query('BEGIN');
				const out = await fn(client);
				await client.query('COMMIT');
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
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
// audit.ts reads $env at import; audit-core is the same insert without it.
const { auditIn, actorOf } = await import('./audit-core');
mock.module('$lib/server/audit', { namedExports: { auditIn, actorOf } });
const ensured: string[][] = [];
mock.module('$lib/server/avatars', {
	namedExports: {
		emailMd5: (e: string) => e,
		ensureAvatarRows: async (emails: string[]) => {
			ensured.push([...emails]);
			return new Map<string, string>();
		}
	}
});

const { migrate, MIGRATIONS } = await import('./migrations');
const { listPublicMembers, countPublicMembers } = await import('./members');
const { actions, load } = await import('../../routes/group/[slug]/admin/landing/+page.server');

const tag = randomBytes(4).toString('hex');
const SLUG = `f04-showcase-${tag}`;
const OTHER_SLUG = `f04-showcase-other-${tag}`;
const ADMIN = { email: `admin-${tag}@example.org`, subject: `email:admin-${tag}@example.org` };
const OTHER_ADMIN = {
	email: `other-${tag}@example.org`,
	subject: `email:other-${tag}@example.org`
};
const MEMBER = { email: `m0-${tag}@example.org`, subject: `email:m0-${tag}@example.org` };

let groupId = '';
let otherGroupId = '';
// Opted-in and active, by name: the only members any setting may show.
const OPTED: { id: string; name: string; email: string }[] = [];
const HIDDEN = new Set<string>();

before(async () => {
	if (!pool) return;
	await migrate(pool);
	const g = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, 'F4'), ($2, 'F4 other') RETURNING id, slug`,
		[SLUG, OTHER_SLUG]
	);
	groupId = g.rows[0].id;
	otherGroupId = g.rows[1].id;
	await pool.query(
		`INSERT INTO group_admin (group_id, ident_subject, email) VALUES ($1, $2, $3), ($4, $5, $6)`,
		[groupId, ADMIN.subject, ADMIN.email, otherGroupId, OTHER_ADMIN.subject, OTHER_ADMIN.email]
	);
	// Names out of insertion order, so "by name" is not "by insert".
	const names = ['Hana', 'Bea', 'Fay', 'Ada', 'Gus', 'Cy', 'Eve', 'Dov'];
	for (const [i, name] of names.entries()) {
		const email = `m${i}-${tag}@example.org`;
		const { rows } = await pool.query<{ id: string }>(
			`INSERT INTO member (group_id, email, ident_subject, name, data, status)
			 VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id`,
			[groupId, email, `email:${email}`, name, { publicProfile: 'TRUE' }]
		);
		OPTED.push({ id: rows[0].id, name, email });
	}
	OPTED.sort((a, b) => a.name.localeCompare(b.name));
	// Sorted first by name, so a filter that slipped would show at the top.
	for (const [email, name, data, status] of [
		[`aaa-out-${tag}@example.org`, 'Aaa Out', { publicProfile: 'FALSE' }, 'active'],
		[`aab-unset-${tag}@example.org`, 'Aab Unset', {}, 'active'],
		[`aac-gone-${tag}@example.org`, 'Aac Gone', { publicProfile: 'TRUE' }, 'inactive']
	] as const) {
		const { rows } = await pool.query<{ id: string }>(
			`INSERT INTO member (group_id, email, name, data, status)
			 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
			[groupId, email, name, data, status]
		);
		HIDDEN.add(rows[0].id);
	}
});

after(async () => {
	if (!pool) return;
	await pool.query(`DELETE FROM audit_event WHERE group_id = ANY($1::uuid[])`, [
		[groupId, otherGroupId].filter(Boolean)
	]);
	await pool.query(`DELETE FROM "group" WHERE slug = ANY($1)`, [[SLUG, OTHER_SLUG]]);
	await pool.end();
});

beforeEach(async () => {
	ensured.length = 0;
	if (pool && groupId) {
		await pool.query(
			`UPDATE "group" SET showcase_enabled = true, showcase_max = NULL, showcase_random = false
			  WHERE id = $1`,
			[groupId]
		);
	}
});

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

test(
	'F4.1: the migration leaves an existing group enabled, unlimited and alphabetical',
	opts,
	async () => {
		const m = MIGRATIONS.find((x) => x.name === 'group_showcase_settings');
		assert.ok(m, 'no showcase migration');
		assert.equal(m.version, Math.max(...MIGRATIONS.map((x) => x.version)));
		const client = await pool!.connect();
		try {
			await client.query('BEGIN');
			await client.query(`SET LOCAL lock_timeout = '10s'`);
			// The schema as it was before the migration, with a group already in it.
			await client.query(
				`ALTER TABLE "group" DROP COLUMN showcase_enabled, DROP COLUMN showcase_max,
			   DROP COLUMN showcase_random`
			);
			await client.query(`INSERT INTO "group" (slug, name) VALUES ($1, 'pre')`, [`f04-pre-${tag}`]);
			await client.query(m.sql);
			const { rows } = await client.query(
				`SELECT showcase_enabled, showcase_max, showcase_random FROM "group" WHERE slug = $1`,
				[`f04-pre-${tag}`]
			);
			assert.deepEqual(rows[0], {
				showcase_enabled: true,
				showcase_max: null,
				showcase_random: false
			});
			for (const bad of [0, 501, -1]) {
				await client.query('SAVEPOINT s');
				await assert.rejects(
					client.query(`UPDATE "group" SET showcase_max = $2 WHERE slug = $1`, [
						`f04-pre-${tag}`,
						bad
					]),
					/group_showcase_max_range/,
					`the column took ${bad}`
				);
				await client.query('ROLLBACK TO SAVEPOINT s');
			}
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	}
);

test(
	'F4.2: with no limit and no random the showcase is every opted-in member by name',
	opts,
	async () => {
		const rows = await listPublicMembers(groupId, { max: null, random: false });
		assert.deepEqual(ids(rows), ids(OPTED));
	}
);

test(
	'F4.2: a limit of N returns the first N by name and ensures avatars for those alone',
	opts,
	async () => {
		const rows = await listPublicMembers(groupId, { max: 3, random: false });
		assert.deepEqual(ids(rows), ids(OPTED.slice(0, 3)));
		assert.deepEqual(
			ensured.flat().sort(),
			OPTED.slice(0, 3)
				.map((m) => m.email)
				.sort()
		);
	}
);

test(
	'F4.2: random with a limit draws N from the whole opted-in set, differently across calls',
	opts,
	async () => {
		const allowed = new Set(ids(OPTED));
		const seen = new Set<string>();
		const reached = new Set<string>();
		for (let i = 0; i < 40; i++) {
			ensured.length = 0;
			const rows = await listPublicMembers(groupId, { max: 3, random: true });
			assert.equal(rows.length, 3);
			for (const r of rows) assert.ok(allowed.has(r.id), `${r.id} was never opted in`);
			assert.equal(ensured.flat().length, 3, 'ensureAvatarRows saw rows past the limit');
			seen.add(ids(rows).join(','));
			for (const r of rows) reached.add(r.id);
		}
		assert.ok(seen.size > 1, 'forty draws returned one selection');
		// A shuffle of the first three by name could never reach the rest.
		assert.ok(
			OPTED.slice(3).some((m) => reached.has(m.id)),
			'the draw never reached past the first three by name'
		);
	}
);

test(
	'F4.2: no combination shows a member who has not opted in or is not active',
	opts,
	async () => {
		for (const random of [false, true]) {
			for (const max of [null, 1, 5, 500]) {
				const rows = await listPublicMembers(groupId, { max, random });
				for (const r of rows)
					assert.ok(!HIDDEN.has(r.id), `${r.name} shown (max ${max}, random ${random})`);
				assert.equal(rows.length, Math.min(max ?? Infinity, OPTED.length));
			}
		}
		assert.equal(await countPublicMembers(groupId), OPTED.length);
	}
);

type Ev = Parameters<(typeof actions)['showcase']>[0];
function event(user: { email: string; subject: string } | null, form: Record<string, string>): Ev {
	const body = new FormData();
	for (const [k, v] of Object.entries(form)) body.set(k, v);
	return {
		request: new Request('https://www.example.org/admin/landing?/showcase', {
			method: 'POST',
			body
		}),
		params: { slug: SLUG },
		locals: { user },
		url: new URL('https://www.example.org/admin/landing')
	} as unknown as Ev;
}

async function settings() {
	const { rows } = await pool!.query(
		`SELECT showcase_enabled, showcase_max, showcase_random FROM "group" WHERE id = $1`,
		[groupId]
	);
	return rows[0];
}

async function audits() {
	const { rows } = await pool!.query<{ category: string; before: unknown; after: unknown }>(
		`SELECT category, before, after FROM audit_event
		  WHERE group_id = $1 AND action = 'showcase.updated' ORDER BY id`,
		[groupId]
	);
	return rows;
}

test('F4.4: the load returns the current settings and the opted-in count', opts, async () => {
	await pool!.query(`UPDATE "group" SET showcase_max = 4, showcase_random = true WHERE id = $1`, [
		groupId
	]);
	const data = (await load(event(ADMIN, {}) as never)) as {
		showcase: unknown;
		optedIn: number;
	};
	assert.deepEqual(data.showcase, { enabled: true, max: 4, random: true });
	assert.equal(data.optedIn, OPTED.length);
});

test(
	'F4.5: a save writes the three columns and one audit row with before and after',
	opts,
	async () => {
		await pool!.query(`DELETE FROM audit_event WHERE group_id = $1`, [groupId]);
		const res = await actions.showcase(event(ADMIN, { max: '5', random: 'on' }));
		assert.deepEqual(res, {
			showcaseSaved: true,
			showcaseValues: { enabled: false, max: '5', random: true }
		});
		assert.deepEqual(await settings(), {
			showcase_enabled: false,
			showcase_max: 5,
			showcase_random: true
		});
		const rows = await audits();
		assert.equal(rows.length, 1);
		assert.equal(rows[0].category, 'content');
		assert.deepEqual(rows[0].before, { enabled: true, max: null, random: false });
		assert.deepEqual(rows[0].after, { enabled: false, max: 5, random: true });

		// The same values again: saved, not audited.
		const again = await actions.showcase(event(ADMIN, { max: '5', random: 'on' }));
		assert.equal((again as { showcaseSaved?: boolean }).showcaseSaved, true);
		assert.equal((await audits()).length, 1, 'an unchanged save wrote an audit row');

		// A blank limit is no limit.
		await actions.showcase(event(ADMIN, { enabled: 'on', max: '' }));
		assert.deepEqual(await settings(), {
			showcase_enabled: true,
			showcase_max: null,
			showcase_random: false
		});
		assert.equal((await audits()).length, 2);
	}
);

test(
	'F4.4: the action refuses 0, 501, a negative and a non-integer limit, echoing the values',
	opts,
	async () => {
		for (const bad of ['0', '501', '-3', '2.5', 'ten']) {
			const res = (await actions.showcase(
				event(ADMIN, { enabled: 'on', max: bad, random: 'on' })
			)) as {
				status: number;
				data: { showcaseError: string; showcaseValues: unknown };
			};
			assert.equal(res.status, 400, bad);
			assert.match(res.data.showcaseError, /1 to 500/);
			assert.deepEqual(res.data.showcaseValues, { enabled: true, max: bad, random: true });
		}
		assert.deepEqual(await settings(), {
			showcase_enabled: true,
			showcase_max: null,
			showcase_random: false
		});
	}
);

async function refusal(fn: () => unknown) {
	try {
		await fn();
	} catch (e) {
		return { status: (e as { status: number }).status, body: (e as { body: unknown }).body };
	}
	assert.fail('the action did not refuse');
}

test(
	'F4.4: another group’s admin and a plain member get the refusal the Markdown save gives',
	opts,
	async () => {
		await pool!.query(`DELETE FROM audit_event WHERE group_id = $1`, [groupId]);
		for (const user of [OTHER_ADMIN, MEMBER]) {
			const showcase = await refusal(() => actions.showcase(event(user, { max: '2' })));
			const markdown = await refusal(() => actions.markdown(event(user, { md: '# x' })));
			assert.deepEqual(showcase, markdown);
			assert.equal(showcase.status, 403);
		}
		assert.deepEqual(await settings(), {
			showcase_enabled: true,
			showcase_max: null,
			showcase_random: false
		});
		assert.equal((await audits()).length, 0);
	}
);

test('F4 invariant: turning the showcase off and on changes no member’s opt-in', opts, async () => {
	const snapshot = async () =>
		(await pool!.query(`SELECT id, data FROM member WHERE group_id = $1 ORDER BY id`, [groupId]))
			.rows;
	const beforeRows = await snapshot();
	await actions.showcase(event(ADMIN, {}));
	await actions.showcase(event(ADMIN, { enabled: 'on' }));
	assert.deepEqual(await snapshot(), beforeRows);
	assert.deepEqual(ids(await listPublicMembers(groupId, { max: null, random: false })), ids(OPTED));
});
