import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { COUNTRIES } from '../../data/field-options';
import { MIGRATIONS, migrate } from '../migrations';
import { isolateGeo } from './geo-fixture';
import { GEO_SNAPSHOT_FILE, inCountry, loadGeoSnapshot } from './places';
import { parseSnapshot } from './snapshot';

// The one test on the full vendored file; every other place test runs on the
// fixture. It checks the file itself (size, rows, the counts R1 names, every
// country COUNTRIES offers), then loads it into empty tables of its own, as
// the migration does on a new database, and rolls back.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 1 }) : null;

before(async () => {
	if (pool) await migrate(pool);
});
after(async () => {
	await pool?.end();
});

test(
	'F7 R1 R2: the full vendored snapshot stays under 8 MB and loads in under 30 seconds',
	opts,
	async () => {
		assert.ok(statSync(GEO_SNAPSHOT_FILE).size < 8 * 1024 * 1024);
		const file = parseSnapshot(readFileSync(GEO_SNAPSHOT_FILE));
		assert.ok(file.places.length > 230_000, `${file.places.length} places`);
		assert.equal(new Set(file.places.map((p) => p.id)).size, file.places.length);
		for (const p of file.places) {
			for (const a of p.alternates) {
				assert.match(a, /^[A-Za-z .'-]+$/);
				assert.ok(a !== p.name && a !== p.asciiName, `${p.id} repeats its name as an alternate`);
			}
		}
		assert.equal(
			file.places.filter((p) => p.name === 'Springfield' && p.countryCode === 'US').length,
			22
		);
		assert.equal(file.places.filter((p) => p.name === 'Paris').length, 11);
		const countries = [...new Map(file.places.map((p) => [p.countryCode, p])).values()];
		const byCode = (code: string) => countries.find((p) => p.countryCode === code)!;
		assert.deepEqual(
			COUNTRIES.filter((c) => !countries.some((p) => inCountry(p, c))),
			[]
		);
		assert.ok(inCountry(byCode('CI'), 'Ivory Coast'));
		assert.ok(inCountry(byCode('CZ'), 'Czech Republic'));
		assert.ok(!inCountry(byCode('CG'), 'DR Congo'));
		const c = await pool!.connect();
		try {
			await c.query('BEGIN');
			await isolateGeo(c);
			const started = Date.now();
			await loadGeoSnapshot(c);
			const ms = Date.now() - started;
			assert.ok(ms < 30_000, `${ms} ms`);
			const { rows } = await c.query(
				`SELECT (SELECT count(*)::int FROM geo_place) AS places,
			        (SELECT snapshot_date::text FROM geo_snapshot) AS date`
			);
			assert.deepEqual(rows[0], { places: file.places.length, date: file.date });
		} finally {
			await c.query('ROLLBACK');
			c.release();
		}
	}
);

// Migration 31 replaces the code-bearing aliases a database loaded before it.
// On a new database migration 29 has just loaded this same file in the same
// transaction, and a second full load would double what every migrating test
// file spends; a database loaded by an earlier deploy still reloads.
test(
	'F8 R2: migration 31 reloads a snapshot an earlier run loaded and skips one this run loaded',
	opts,
	async () => {
		const m31 = MIGRATIONS.find((m) => m.version === 31)!;
		const SF = 5391959;
		const sfo = async () =>
			(
				await c.query(
					`SELECT count(*)::int AS n FROM geo_place_name WHERE place_id = $1 AND name_folded = 'sfo'`,
					[SF]
				)
			).rows[0].n;
		const c = await pool!.connect();
		try {
			await c.query('BEGIN');
			await isolateGeo(c);
			await loadGeoSnapshot(c);
			await c.query(`INSERT INTO geo_place_name (place_id, name_folded) VALUES ($1, 'sfo')`, [SF]);
			const skipped = await m31.run!(c);
			assert.equal(await sfo(), 1, 'migration 31 reloaded the snapshot this run loaded');

			await c.query(`UPDATE geo_snapshot SET loaded_at = now() - interval '1 day'`);
			const reloaded = await m31.run!(c);
			assert.notEqual(reloaded, skipped);
			assert.equal(await sfo(), 0, 'an earlier load kept its airport-code alias');
		} finally {
			await c.query('ROLLBACK');
			c.release();
		}
	}
);

// The vendored file as geo:snapshot regenerated it, aliases taken from
// alternateNamesV2's labeled rows. Before that, 7,803 aliases were three
// capital letters, nearly all airport codes; what is left are abbreviations
// GeoNames labels as such. Reads only the file, so it runs with no database.
test('F8 R2: the vendored snapshot carries no code as an alias', () => {
	const full = parseSnapshot(readFileSync(GEO_SNAPSHOT_FILE));
	const alts = new Map(full.places.map((p) => [p.id, p.alternates]));
	const has = (id: number, a: string) => alts.get(id)?.includes(a);
	assert.ok(!has(5391959, 'SFO') && !has(5368361, 'LAX') && !has(5391811, 'SAN'));
	assert.ok(!has(2332459, 'LOS'));
	assert.ok(has(5128581, 'NYC') && has(5391959, 'SF') && has(5368361, 'LA'));
	const threeCaps = full.places.flatMap((p) => p.alternates.filter((a) => /^[A-Z]{3}$/.test(a)));
	assert.ok(threeCaps.length < 500, `${threeCaps.length} three-capital aliases`);
});
