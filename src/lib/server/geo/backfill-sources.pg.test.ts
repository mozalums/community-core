import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';
import { BACKFILL_FIELDS, fieldSchemaWith } from '../field-schema-fake';
import { geoFixture } from './geo-fixture';

// The backfill's two sources through scripts/geonames-backfill.ts itself, on a
// legacy skin (countries, cities and the `town` Other place, validated by the
// loader) over the fixture gazetteer in a rolled-back transaction. Each run
// imports the script afresh, so its argument parser and skin lookup run too.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
mock.module('$lib/server/field-schema', {
	namedExports: fieldSchemaWith(BACKFILL_FIELDS)
});
const { migrate } = await import('../migrations');
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const geo = geoFixture(pool);
let current: pg.PoolClient;
let finished: () => void;
mock.module('../../../../scripts/db', {
	namedExports: {
		scriptPool: () => ({
			query: (text: string, values?: unknown[]) => current.query(text, values),
			connect: async () => ({
				query: (text: string, values?: unknown[]) =>
					current.query(
						(
							{
								BEGIN: 'SAVEPOINT backfill_src',
								COMMIT: 'RELEASE SAVEPOINT backfill_src',
								ROLLBACK: 'ROLLBACK TO SAVEPOINT backfill_src'
							} as Record<string, string>
						)[text] ?? text,
						values
					),
				release() {}
			}),
			end: async () => finished()
		})
	}
});

before(async () => {
	if (pool) {
		await migrate(pool);
		await geo.open();
	}
});
after(async () => {
	await geo.close();
	await pool?.end();
});

const TORONTO = 6167865;
const PACIFICA = 5380420;
let runs = 0;

async function cli(c: pg.PoolClient, args: string[]): Promise<string[]> {
	current = c;
	const saved = process.argv;
	const lines: string[] = [];
	const logger = mock.method(console, 'log', (...a: unknown[]) => lines.push(a.join(' ')));
	try {
		const done = new Promise<void>((resolve) => {
			finished = resolve;
		});
		process.argv = [process.execPath, 'scripts/geonames-backfill.ts', ...args];
		await import(`../../../../scripts/geonames-backfill.ts?run=${++runs}`);
		await done;
	} finally {
		process.argv = saved;
		logger.mock.restore();
	}
	return lines;
}

async function cast(c: pg.PoolClient, members: Record<string, Record<string, string>>) {
	const slug = `f7-sources-${crypto.randomUUID()}`;
	const {
		rows: [group]
	} = await c.query('INSERT INTO "group" (slug, name) VALUES ($1, $1) RETURNING id', [slug]);
	const ids: Record<string, string> = {};
	for (const [name, data] of Object.entries(members)) {
		const {
			rows: [m]
		} = await c.query(
			`INSERT INTO member (group_id, email, name, city, data, status)
			 VALUES ($1, $2, $3, nullif($4, ''), $5::jsonb, 'active') RETURNING id`,
			[group.id, `${name}@example.org`, name, data.city ?? '', JSON.stringify(data)]
		);
		ids[name] = m.id;
	}
	return { slug, groupId: group.id as string, ids };
}

const location = async (c: pg.PoolClient, id: string) =>
	(
		await c.query(
			`SELECT city, place_id, data->>'city' AS city_field, data->>'town' AS other,
			        data->>'country' AS country FROM member WHERE id = $1`,
			[id]
		)
	).rows[0];

const audits = async (c: pg.PoolClient, groupId: string) =>
	(
		await c.query(
			`SELECT meta FROM audit_event WHERE group_id = $1 AND action = 'location.backfill'`,
			[groupId]
		)
	).rows.map((r) => r.meta);

test('F7 R6 R8: a resolvable Other place links and rewrites only the city copies', opts, () =>
	geo.run(async (c) => {
		const { slug, groupId, ids } = await cast(c, {
			ada: { city: 'San Francisco', town: 'Pacifica', country: 'United States' },
			bea: { town: 'Pacifica', country: 'United States' }
		});
		const dry = await cli(c, ['--group', slug]);
		assert.match(dry.join('\n'), /2 matched \(2 from Other place, 0 from city\)/);
		assert.equal((await location(c, ids.ada)).place_id, null, 'the dry run writes nothing');
		const lines = await cli(c, ['--group', slug, '--apply']);
		assert.match(
			lines.join('\n'),
			/applied: 2 member\(s\) linked \(2 from Other place, 0 from city\)/
		);
		const want = {
			city: 'Pacifica',
			place_id: PACIFICA,
			city_field: 'Pacifica',
			other: 'Pacifica',
			country: 'United States'
		};
		assert.deepEqual(await location(c, ids.ada), want);
		assert.deepEqual(await location(c, ids.bea), want, 'an empty old city still links');
		assert.deepEqual(await audits(c, groupId), [{ linked: 2, fromOther: 2, fromCity: 0 }]);
	})
);

test(
	'F7 R6 R8: an unresolvable Other place falls back to the city, which stays as stored',
	opts,
	() =>
		geo.run(async (c) => {
			const { slug, groupId, ids } = await cast(c, {
				ada: { city: 'Toronto', town: 'Atlantis', country: 'Canada' },
				bea: { city: 'Cambridge', town: 'Atlantis', country: 'United States' },
				cy: { town: 'Springfield', country: 'United States' }
			});
			const lines = (await cli(c, ['--group', slug, '--apply'])).join('\n');
			assert.match(lines, /1 matched \(0 from Other place, 1 from city\), 2 ambiguous/);
			// Each diagnostic names the text last tried: the city after an
			// unresolved Other place, the Other place when there is no city.
			assert.match(lines, /ambiguous\tcity\t1\t[^\n]*"Cambridge"/);
			assert.match(lines, /ambiguous\tOther place\t1\t[^\n]*"Springfield"/);
			assert.deepEqual(await location(c, ids.ada), {
				city: 'Toronto',
				place_id: TORONTO,
				city_field: 'Toronto',
				other: 'Atlantis',
				country: 'Canada'
			});
			assert.deepEqual(await audits(c, groupId), [{ linked: 1, fromOther: 0, fromCity: 1 }]);
		})
);

test('F7 R6 R8: --other-field naming a key the skin lacks skips the Other place', opts, () =>
	geo.run(async (c) => {
		const { slug, ids } = await cast(c, {
			ada: { city: 'Toronto', town: 'Hamilton', country: 'Canada' }
		});
		const lines = (await cli(c, ['--group', slug, '--other-field', 'nowhere', '--apply'])).join(
			'\n'
		);
		assert.match(lines, /no free-text field "nowhere"/);
		assert.match(lines, /applied: 1 member\(s\) linked \(0 from Other place, 1 from city\)/);
		assert.deepEqual(await location(c, ids.ada), {
			city: 'Toronto',
			place_id: TORONTO,
			city_field: 'Toronto',
			other: 'Hamilton',
			country: 'Canada'
		});
	})
);

test('F7 R6: a changed Other place cannot receive the stale backfill plan', opts, () =>
	geo.run(async (c) => {
		const { slug, ids, groupId } = await cast(c, {
			ada: { city: 'Toronto', town: 'Hamilton', country: 'Canada' }
		});
		const { planBackfill, applyBackfill } = await import('./backfill');
		const plan = await planBackfill(c, {
			countryKey: 'country',
			otherKey: 'town',
			cityKey: 'city',
			cityPrivate: false,
			group: slug
		});
		await c.query(`UPDATE member SET data = data || '{"town":"Atlantis"}' WHERE id = $1`, [
			ids.ada
		]);
		const pool = {
			connect: async () => ({
				query: (text: string, values?: unknown[]) =>
					c.query(
						(
							{
								BEGIN: 'SAVEPOINT s',
								COMMIT: 'RELEASE SAVEPOINT s',
								ROLLBACK: 'ROLLBACK TO SAVEPOINT s'
							} as Record<string, string>
						)[text] ?? text,
						values
					),
				release() {}
			})
		};
		await applyBackfill(pool, plan);
		assert.deepEqual(await location(c, ids.ada), {
			city: 'Toronto',
			place_id: null,
			city_field: 'Toronto',
			other: 'Atlantis',
			country: 'Canada'
		});
		assert.ok((await audits(c, groupId)).every((m) => m.linked === 0));
	})
);
