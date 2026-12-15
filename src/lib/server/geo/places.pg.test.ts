import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { migrate } from '../migrations';
import { fixtureSnapshot, geoFixture } from './geo-fixture';
import { FOLDED_LENGTH, foldSql, loadGeoSnapshot, resolvePlaceText, searchPlaces } from './places';
import { parseSnapshot } from './snapshot';

// The place tables against a real Postgres: every test but the last runs on the
// fixture inside a rolled-back transaction (geo-fixture.ts). The full
// vendored file has a test of its own, in places-full.pg.test.ts.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;
const geo = geoFixture(pool);

before(async () => {
	if (!pool) return;
	await migrate(pool);
	await geo.open();
});
after(async () => {
	await geo.close();
	await pool?.end();
});

const PARIS_FR = 2988507;
const PARIS_TX = 4717560;
const NYC = 5128581;
const SF = 5391959;
const TORONTO = 6167865;

const labels = (rows: { label: string }[]) => rows.map((r) => r.label);

test(
	'F7 R2: the fixture round-trips through loadGeoSnapshot into both tables and the snapshot date',
	opts,
	() =>
		geo.run(async (c) => {
			const fixture = parseSnapshot(readFileSync(fixtureSnapshot()));
			const { rows: places } = await c.query(
				`SELECT id, name, ascii_name, country_code, country_name, admin1_name, lat, lon, population
			   FROM geo_place ORDER BY id`
			);
			assert.equal(places.length, fixture.places.length);
			const sf = places.find((p) => p.id === SF);
			assert.deepEqual(
				{ ...sf, lat: Math.round(sf.lat * 100) / 100 },
				{
					id: SF,
					name: 'San Francisco',
					ascii_name: 'San Francisco',
					country_code: 'US',
					country_name: 'United States',
					admin1_name: 'California',
					lat: 37.77,
					lon: -122.41942,
					population: 827526
				}
			);
			const { rows: names } = await c.query(
				`SELECT name_folded FROM geo_place_name WHERE place_id = $1 ORDER BY 1`,
				[NYC]
			);
			const folded = names.map((n) => n.name_folded);
			assert.ok(folded.includes('new york city') && folded.includes('nyc'));
			assert.equal(new Set(folded).size, folded.length, 'one row per distinct folded name');
			const { rows: zurich } = await c.query(
				`SELECT count(*)::int AS n FROM geo_place_name WHERE place_id = 2657896 AND name_folded = 'zurich'`
			);
			assert.equal(zurich[0].n, 1, 'Zürich folds to one row however it is spelled');
			const { rows: snap } = await c.query(
				`SELECT snapshot_date::text AS date, places FROM geo_snapshot`
			);
			assert.deepEqual(snap, [{ date: fixture.date, places: fixture.places.length }]);
		})
);

test(
	'F7 R2: a reload keeps a member linked to a place it still holds and unlinks one it dropped',
	opts,
	() =>
		geo.run(async (c) => {
			// The member table's own link, as migration 29 declares it.
			const { rows: fk } = await c.query(
				`SELECT confrelid::regclass::text AS target, confdeltype AS on_delete
			   FROM pg_constraint
			  WHERE conrelid = 'public.member'::regclass AND contype = 'f'
			    AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
			                         WHERE attrelid = 'public.member'::regclass AND attname = 'place_id')]`
			);
			assert.deepEqual(fk, [{ target: 'public.geo_place', on_delete: 'n' }]);
			// The same link to the fixture's places, which the shared member table
			// cannot hold.
			await c.query(
				`CREATE TABLE member (email text, city text,
			   place_id integer REFERENCES geo_place ON DELETE SET NULL)`
			);
			await c.query(
				`INSERT INTO member VALUES ('kept@example.org', 'Paris', $1), ('gone@example.org', 'Toronto', $2)`,
				[PARIS_FR, TORONTO]
			);
			await loadGeoSnapshot(c, fixtureSnapshot());
			await loadGeoSnapshot(c, fixtureSnapshot([TORONTO]));
			const { rows } = await c.query(`SELECT email, city, place_id FROM member ORDER BY email`);
			assert.deepEqual(rows, [
				{ email: 'gone@example.org', city: 'Toronto', place_id: null },
				{ email: 'kept@example.org', city: 'Paris', place_id: PARIS_FR }
			]);
			const { rows: gone } = await c.query(`SELECT 1 FROM geo_place WHERE id = $1`, [TORONTO]);
			assert.equal(gone.length, 0);
		})
);

test('F7 R4: "par" offers Paris, France before Paris, Texas, at most ten', opts, () =>
	geo.run(async (c) => {
		const rows = await searchPlaces(c, 'par');
		assert.ok(rows.length <= 10);
		const ids = rows.map((r) => r.id);
		assert.ok(ids.includes(PARIS_FR) && ids.includes(PARIS_TX), JSON.stringify(rows));
		assert.ok(ids.indexOf(PARIS_FR) < ids.indexOf(PARIS_TX));
		assert.equal(rows.find((r) => r.id === PARIS_FR)!.label, 'Paris, Île-de-France, France');
		// Exact names first, then every prefix match. "PAR" is Paris's airport
		// code, never an alias, so the town named Par is the one exact match.
		assert.deepEqual(labels(rows).slice(0, 2), [
			'Par, England, United Kingdom',
			'Paris, Île-de-France, France'
		]);
	})
);

test('F7 R4: "nyc" offers New York City first, by its alternate name', opts, () =>
	geo.run(async (c) => {
		const rows = await searchPlaces(c, 'NYC');
		assert.deepEqual(rows[0], { id: NYC, label: 'New York City, New York, United States' });
	})
);

test('F7 R4: "san francuisco" offers San Francisco by trigram similarity', opts, () =>
	geo.run(async (c) => {
		const rows = await searchPlaces(c, 'san francuisco');
		assert.ok(
			rows.some((r) => r.id === SF),
			JSON.stringify(rows)
		);
	})
);

test('F7 R4: one folded character answers nothing and asks the database nothing', async () => {
	const refuse = {
		query: async () => {
			throw new Error('no query expected');
		}
	};
	assert.deepEqual(await searchPlaces(refuse, 'p'), []);
	assert.deepEqual(await searchPlaces(refuse, '  é '), []);
	assert.deepEqual(await searchPlaces(refuse, ''), []);
});

test(
	'F7 R5: typed text links only where it names one place, or one biggest in the country',
	opts,
	() =>
		geo.run(async (c) => {
			const id = async (text: string, country?: string) =>
				(await resolvePlaceText(c, text, { country }))?.id ?? null;
			assert.equal(await id('san francisco'), SF);
			assert.equal(await id('Paris'), null, 'eleven places, no country');
			assert.equal(await id('Paris', 'France'), PARIS_FR);
			assert.equal(await id('Paris', 'United States'), PARIS_TX);
			assert.equal(await id('NYC', 'United States'), NYC);
			assert.equal(await id('Atlantis', 'Greece'), null);
			const kept = await resolvePlaceText(c, 'Paris', { currentPlaceId: PARIS_TX });
			assert.equal(kept?.id, PARIS_TX, 'the member’s current place wins while the text names it');
		})
);

test('F7 R4: the short-query gate folds every code point to the length Postgres does', opts, () =>
	geo.run(async (c) => {
		const { rows } = await c.query<{ cp: number; n: number }>(
			`SELECT cp, char_length(${foldSql('chr(cp)')}) AS n
			   FROM generate_series(1, 1114111) cp
			  WHERE cp NOT BETWEEN 55296 AND 57343
			    AND char_length(${foldSql('chr(cp)')}) <> 1
			    AND normalize(chr(cp), NFC) = chr(cp)`
		);
		const fromDb = new Map(rows.map((r) => [r.cp, r.n]));
		const composed = [...FOLDED_LENGTH].filter(
			([cp]) => String.fromCodePoint(cp).normalize('NFC') === String.fromCodePoint(cp)
		);
		assert.deepEqual(new Map(composed), fromDb);
	})
);
