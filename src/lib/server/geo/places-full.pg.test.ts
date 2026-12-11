import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { migrate } from '../migrations';
import { isolateGeo } from './geo-fixture';
import { GEO_SNAPSHOT_FILE, loadGeoSnapshot } from './places';
import { parseSnapshot } from './snapshot';

// The one test on the full vendored file; every other place test runs on the
// fixture (places.pg.test.ts). It loads into empty tables of its own, as the
// migration does on a new database, and rolls back.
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

test('F7 R2: the full vendored snapshot loads in under 30 seconds', opts, async () => {
	const file = parseSnapshot(readFileSync(GEO_SNAPSHOT_FILE));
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
});
