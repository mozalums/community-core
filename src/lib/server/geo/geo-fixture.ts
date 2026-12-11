// Test support: the place tables loaded from places.fixture.tsv (39 real
// GeoNames rows, among them every place the tests name) inside a transaction
// that is always rolled back. The fixture loads once per file; each test runs
// in a savepoint rolled back after it.
//
// The tables are a private schema's, first on the transaction's search path,
// so the vendored gazetteer the migration loaded into the shared test database
// is neither changed nor locked while other test files read it. A member row
// still lives in the shared `member` table, whose place_id refers to the
// shared `geo_place`: the fixture's places are real GeoNames ids, which that
// table holds too.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type pg from 'pg';
import { GEO_NAME_INDEX_SQL, loadGeoSnapshot } from './places';

const FIXTURE_TSV = new URL('./places.fixture.tsv', import.meta.url);

// The fixture as a snapshot file, less any place in `drop`.
export function fixtureSnapshot(drop: readonly number[] = []): string {
	const lines = readFileSync(FIXTURE_TSV, 'utf8')
		.split('\n')
		.filter((l, i) => l && (i === 0 || !drop.includes(Number(l.split('\t')[0]))));
	const file = join(mkdtempSync(join(tmpdir(), 'geo-fixture-')), 'places.tsv.gz');
	writeFileSync(file, gzipSync(lines.join('\n') + '\n'));
	return file;
}

// Gives the caller's transaction empty place tables of its own: a schema that
// dies with the transaction, ahead of public on its search path.
export async function isolateGeo(client: pg.PoolClient): Promise<string> {
	const schema = `geo_fixture_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
	await client.query(`CREATE SCHEMA ${schema}`);
	for (const t of ['geo_place', 'geo_place_name', 'geo_snapshot']) {
		await client.query(
			`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`
		);
	}
	await client.query(`ALTER TABLE ${schema}.geo_place ADD PRIMARY KEY (id)`);
	await client.query(`ALTER TABLE ${schema}.geo_snapshot ADD PRIMARY KEY (one)`);
	await client.query(`SET LOCAL search_path = ${schema}, public`);
	await client.query(GEO_NAME_INDEX_SQL);
	return schema;
}

export type GeoFixture = {
	open(): Promise<void>;
	close(): Promise<void>;
	// Runs `fn` on the fixture's client and rolls back what it did.
	run<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T>;
	// Named exports for mock.module('$lib/server/postgres'): app code runs on
	// the fixture's client, a transaction of its own as a savepoint, so what
	// the app commits is rolled back with the test.
	postgres: Record<string, unknown>;
};

export function geoFixture(pool: pg.Pool | null): GeoFixture {
	let client: pg.PoolClient | null = null;
	let n = 0;
	const current = () => {
		if (!client) throw new Error('geo-fixture: open() has not run');
		return client;
	};
	async function inSavepoint<T>(fn: (c: pg.PoolClient) => Promise<T>, keep: boolean): Promise<T> {
		const c = current();
		const sp = `geo_fixture_${++n}`;
		await c.query(`SAVEPOINT ${sp}`);
		try {
			const out = await fn(c);
			await c.query(keep ? `RELEASE SAVEPOINT ${sp}` : `ROLLBACK TO SAVEPOINT ${sp}`);
			return out;
		} catch (e) {
			await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
			throw e;
		}
	}
	return {
		async open() {
			client = await pool!.connect();
			await client.query('BEGIN');
			await isolateGeo(client);
			await loadGeoSnapshot(client, fixtureSnapshot());
		},
		async close() {
			if (!client) return;
			await client.query('ROLLBACK').catch(() => {});
			client.release();
			client = null;
		},
		run: (fn) => inSavepoint(fn, false),
		postgres: {
			pgPool: () => pool,
			closePool: async () => {},
			query: (text: string, values?: unknown[]) => current().query(text, values),
			withTransaction: <T>(fn: (c: pg.PoolClient) => Promise<T>) => inSavepoint(fn, true)
		}
	};
}
