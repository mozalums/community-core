import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';
import { geoFixture } from './geo-fixture';

// F8: a directory search whose whole query names a place also returns the
// members around it, on the default skin (a members-visible `places` city)
// over the fixture gazetteer, in a rolled-back transaction.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const geo = geoFixture(pool);

const GROUP = { id: '', slug: 'f08-nearby-search', name: 'F8 nearby search', status: 'active' };

mock.module('$lib/server/postgres', { namedExports: geo.postgres });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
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
mock.module('$lib/server/stars', { namedExports: { getStarredIds: async () => new Set() } });

const { migrate } = await import('../migrations');
const { searchMembers } = await import('../members');
const { load } = await import('../../../routes/group/[slug]/members/+page.server');

const P = {
	SF: 5391959,
	OAKLAND: 5378538,
	PALO_ALTO: 5380748,
	SAN_JOSE: 5392171,
	NYC: 5128581,
	JERSEY_CITY: 5099836,
	NEWARK: 5101798,
	PHILADELPHIA: 4560349,
	SPRINGFIELD_IL: 4250542,
	CHICOPEE: 4933002,
	NIXA: 4400648,
	LONDON_UK: 2643743
};

// Name, city text, place, country. Bo's city text names no place, so only
// the place link can find him; Fay lives in Oakland with no link at all.
const MEMBERS: [string, string, number | null, string][] = [
	['Ada', 'San Francisco', P.SF, 'United States'],
	['Bo', 'The City', P.SF, 'United States'],
	['Cy', 'Oakland', P.OAKLAND, 'United States'],
	['Di', 'Palo Alto', P.PALO_ALTO, 'United States'],
	['Ed', 'San Jose', P.SAN_JOSE, 'United States'],
	['Fay', 'Oakland', null, 'United States'],
	['Gus', 'New York City', P.NYC, 'United States'],
	['Hal', 'Jersey City', P.JERSEY_CITY, 'United States'],
	['Ian', 'Newark', P.NEWARK, 'United States'],
	['Jo', 'Philadelphia', P.PHILADELPHIA, 'United States'],
	['Kim', 'Springfield', P.SPRINGFIELD_IL, 'United States'],
	['Lu', 'Chicopee', P.CHICOPEE, 'United States'],
	['Mo', 'Nixa', P.NIXA, 'United States'],
	['Francisco Sanchez', 'London', P.LONDON_UK, 'United Kingdom']
];

before(async () => {
	if (!pool) return;
	await migrate(pool);
	await geo.open();
	const q = geo.postgres.query as (t: string, v?: unknown[]) => Promise<pg.QueryResult>;
	const { rows } = await q(`INSERT INTO "group" (slug, name) VALUES ($1, $2) RETURNING id`, [
		GROUP.slug,
		GROUP.name
	]);
	GROUP.id = rows[0].id;
	for (const [i, [name, city, place, country]] of MEMBERS.entries()) {
		await q(
			`INSERT INTO member (group_id, email, name, city, place_id, data, status)
			 VALUES ($1, $2, $3, $4, $5, $6, 'active')`,
			[GROUP.id, `f08-${i}@example.org`, name, city, place, { city, country }]
		);
	}
});
after(async () => {
	await geo.close();
	await pool?.end();
});

const names = async (q: string, filters?: { key: string; value: string }[]) =>
	(await searchMembers(GROUP.id, { q, filters })).members.map((m) => m.name);

async function withSettings<T>(set: string, fn: () => Promise<T>): Promise<T> {
	return geo.run(async (c) => {
		await c.query(`UPDATE "group" SET ${set} WHERE id = $1`, [GROUP.id]);
		return fn();
	});
}

test(
	'F8 R2: "San Francisco" returns San Francisco, Oakland and Palo Alto, not San Jose or an unlinked Oaklander',
	opts,
	async () => {
		const got = await names('San Francisco');
		assert.deepEqual(got, ['Francisco Sanchez', 'Ada', 'Bo', 'Cy', 'Di']);
		assert.ok(!got.includes('Ed'), 'San Jose is 67 km away, past the 50 km default');
		assert.ok(!got.includes('Fay'), 'a member with no place link is found by text only');
	}
);

test(
	'F8 R2: a text match on a name ranks above every place match, and the same-place member above a nearer neighbor',
	opts,
	async () => {
		const got = await names('San Francisco');
		assert.equal(got[0], 'Francisco Sanchez');
		// Bo matches no word; his place is San Francisco itself, so he ranks
		// above Cy (13.5 km) and Di (44.3 km), who rank by distance.
		assert.ok(got.indexOf('Bo') < got.indexOf('Cy'));
		assert.ok(got.indexOf('Cy') < got.indexOf('Di'));
	}
);

test(
	'F8 R2: "NYC" returns New York City, Jersey City and Newark, not Philadelphia',
	opts,
	async () => {
		assert.deepEqual(await names('NYC'), ['Gus', 'Hal', 'Ian']);
		assert.deepEqual(await names('nyc'), ['Gus', 'Hal', 'Ian']);
	}
);

test('F8 R2: "san francuisco" searches as "San Francisco" does', opts, async () => {
	const typo = await searchMembers(GROUP.id, { q: 'san francuisco' });
	assert.deepEqual(
		typo.members.map((m) => m.name),
		['Ada', 'Bo', 'Cy', 'Di']
	);
	assert.equal(typo.fuzzy, false);
	assert.equal(typo.relaxed, false);
});

test('F8 R2: a query that only begins a place name widens nothing', opts, async () => {
	for (const q of ['san', 'San Fran', 'new y']) {
		const got = await names(q);
		for (const n of ['Bo', 'Cy', 'Di', 'Hal', 'Ian'])
			assert.ok(!got.includes(n), `"${q}" found ${n} by place`);
	}
});

test('F8 R2: "Springfield" searches around each Springfield', opts, async () => {
	const got = await names('Springfield');
	assert.equal(got[0], 'Kim');
	assert.ok(got.includes('Lu'), 'Chicopee, beside Springfield, Massachusetts');
	assert.ok(got.includes('Mo'), 'Nixa, beside Springfield, Missouri');
});

test('F8 R2: with nearby search off, "NYC" returns only New York City members', opts, async () => {
	await withSettings('nearby_enabled = false', async () => {
		assert.deepEqual(await names('NYC'), ['Gus']);
		assert.deepEqual(await names('San Francisco'), ['Francisco Sanchez', 'Ada', 'Bo']);
	});
});

test(
	'F8 R2: scaled by population, Palo Alto is in reach of San Francisco at tier 3 and out of it at tier 2',
	opts,
	async () => {
		await withSettings('nearby_scaled = true', async () => {
			const got = await names('San Francisco');
			assert.ok(got.includes('Di'), '827,526 people is tier 3: 60 km');
			assert.ok(!got.includes('Ed'));
		});
		await withSettings('nearby_scaled = true, nearby_tier2_pop = 900000', async () => {
			const got = await names('San Francisco');
			assert.ok(!got.includes('Di'), 'under 900,000 is tier 2: 30 km');
			assert.ok(got.includes('Cy'));
		});
	}
);

test(
	'F8 R2: a field filter nobody passes returns nobody, even when the query names a place',
	opts,
	async () => {
		assert.deepEqual(await names('NYC', [{ key: 'country', value: 'Canada' }]), []);
		assert.deepEqual(await names('NYC', [{ key: 'country', value: 'United States' }]), [
			'Gus',
			'Hal',
			'Ian'
		]);
	}
);

test('F8 invariant: a directory tile gains no field from a place match', opts, async () => {
	const out = (await load({
		params: { slug: GROUP.slug },
		url: new URL(`https://example.org/group/${GROUP.slug}/members?q=San%20Francisco`),
		parent: async () => ({}),
		locals: { user: { id: 'u1', email: 'r@example.org', subject: 'email:r@example.org' } }
	} as unknown as Parameters<typeof load>[0])) as {
		members: Record<string, unknown>[];
		relaxed: boolean;
		fuzzy: boolean;
	};
	assert.deepEqual(
		out.members.map((m) => m.name),
		['Francisco Sanchez', 'Ada', 'Bo', 'Cy', 'Di']
	);
	for (const m of out.members) {
		assert.deepEqual(Object.keys(m).sort(), [
			'avatarId',
			'city',
			'id',
			'matched',
			'name',
			'ref',
			'starred'
		]);
	}
});

// The vendored gazetteer the migration loaded, outside the fixture. An exact
// name or alias always resolves ("san" is the towns named San); what keeps a
// code from resolving is that no alias is one, so SFO, LAX, SAN and LOS name
// no airport's city.
test('F8 R2: on the full gazetteer, names and abbreviations resolve and codes and partial words do not', opts, async () => {
	const { placesForQuery } = await import('./places');
	const ids = async (q: string) => (await placesForQuery(pool!, q)).map((p) => p.id);
	const LA = 5368361;
	const SAN_DIEGO = 5391811;
	const LAGOS = 2332459;
	for (const q of ['san fr', 'San Fran', 'new y'])
		assert.deepEqual(await ids(q), [], `"${q}" named a place`);
	const named = async (f: string) =>
		(
			await pool!.query<{ id: number }>(
				`SELECT DISTINCT place_id AS id FROM geo_place_name WHERE name_folded = $1 ORDER BY place_id`,
				[f]
			)
		).rows.map((r) => r.id);
	const san = (await ids('san')).sort((a, b) => a - b);
	assert.ok(san.length > 0, '"san" names the places called San');
	assert.deepEqual(san, await named('san'));
	assert.ok(!san.includes(SAN_DIEGO), '"san" resolved through a code');
	assert.ok(!(await ids('SFO')).includes(P.SF), '"SFO" resolved to San Francisco');
	assert.ok(!(await ids('LAX')).includes(LA), '"LAX" resolved to Los Angeles');
	const los = await ids('los');
	assert.ok(!los.includes(LAGOS) && !los.includes(P.SF), `"los" resolved through a code: ${los}`);
	assert.deepEqual(await ids('SF'), [P.SF]);
	assert.equal((await ids('NYC'))[0], P.NYC);
	assert.ok((await ids('LA')).includes(LA));
	assert.equal((await ids('San Francisco'))[0], P.SF);
	assert.equal((await ids('san francuisco'))[0], P.SF);
	assert.ok((await ids('Springfield')).length >= 22);
});

test('F8 review R2: every exact name resolves, including Bath', opts, async () => {
  const { placesForQuery } = await import('./places');
  const exact = await pool!.query<{id:number}>(`SELECT DISTINCT place_id AS id FROM geo_place_name WHERE name_folded='bath' ORDER BY place_id`);
  assert.ok(exact.rows.some(p => p.id === 2656173));
  const actual = (await placesForQuery(pool!, 'Bath')).map(p => p.id).sort((a,b) => a-b);
  assert.deepEqual(actual, exact.rows.map(p => p.id));
});

test('F8 regression: nearby results obey a negated query term', opts, async () => {
  const got = await names('-San Francisco');
  console.log('negated San with Francisco:', got);
  assert.ok(!got.includes('Ada'), 'San Francisco contains the excluded word San');
  assert.ok(got.includes('Francisco Sanchez'), 'a passing text match must remain');
});
