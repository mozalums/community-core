import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { RETIRED_PLACE_SEARCH_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// A retired field keeps its value in `data`, where a members-visible field
// lives, so only the schema keeps search from reading it.
mock.module('$lib/server/field-schema', {
	namedExports: fieldSchemaWith(RETIRED_PLACE_SEARCH_FIELDS)
});

//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };

const { default: pg } = await import('pg');
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const SLUG = 'retired-place-search';
const GROUP = {
	id: '',
	slug: SLUG,
	name: 'Retired place search',
	landingMd: null,
	status: 'active'
};

mock.module('$lib/server/postgres', {
	namedExports: {
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async () => assert.fail('search writes nothing')
	}
});
mock.module('$lib/server/groups', {
	namedExports: { getGroupBySlug: async () => GROUP, resolveGroupAdmin: async () => false }
});
mock.module('$lib/server/avatars', {
	namedExports: {
		emailMd5: (s: string) => s,
		ensureAvatarRows: async () => new Map(),
		avatarIdsByEmailMd5: async () => new Map(),
		getAvatarByEmail: async () => null,
		recordGravatar: async () => {}
	}
});

const { migrate } = await import('./migrations');
const { load } = await import('../../routes/group/[slug]/members/+page.server');

type Tile = { name: string | null; matched: { label: string; words: string[] }[] };
async function tiles(q: string): Promise<Tile[]> {
	const out = (await load({
		params: { slug: SLUG },
		url: new URL(`https://example.org/group/${SLUG}/members?q=${q}`),
		parent: async () => ({}),
		locals: { user: { id: 'u1', email: 'r@example.org', subject: 'email:r@example.org' } }
	} as unknown as Parameters<typeof load>[0])) as { members: Tile[] };
	return out.members;
}

before(async () => {
	if (!pool) return;
	await migrate(pool);
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $2)
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
		[SLUG, GROUP.name]
	);
	GROUP.id = rows[0].id;
	await pool.query('DELETE FROM member WHERE group_id = $1', [GROUP.id]);
	for (const [name, city, data] of [
		['Ada Lovelace', 'Atlanta', { country: 'United States', town: 'Hampstead' }],
		['Bea Kerr', 'Hampstead', { country: 'United Kingdom' }]
	] as const) {
		await pool.query(
			`INSERT INTO member (group_id, email, name, city, data, status)
			 VALUES ($1, $2, $3, $4, $5::jsonb, 'active')`,
			[GROUP.id, `${name.replace(/\W/g, '')}@example.org`, name, city, data]
		);
	}
});
after(async () => {
	if (!pool) return;
	await pool.query('DELETE FROM member WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM "group" WHERE id = $1', [GROUP.id]);
	await pool.end();
});

test('a retired field neither finds a member nor names itself on a tile', opts, async () => {
	const found = await tiles('hampstead');
	assert.deepEqual(
		found.map((m) => m.name),
		['Bea Kerr']
	);
	assert.ok(found.every((m) => m.matched.every((x) => x.label !== 'Other place')));
});
