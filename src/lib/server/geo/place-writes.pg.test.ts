import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';
import type { ProfileUpdate } from '../member-edit';
import { geoFixture } from './geo-fixture';

// Everything that writes member.place_id, on the default skin (a `places` city
// and a derived `countries` country) against a real Postgres, over the fixture
// gazetteer in a rolled-back transaction: the profile save, the CSV import and
// the backfill.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const geo = geoFixture(pool);

mock.module('$lib/server/postgres', { namedExports: geo.postgres });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});

const { migrate } = await import('../migrations');
const { saveMemberProfile } = await import('../member-edit');
const { MemberWriteError } = await import('../member-write-core');
const { runImport } = await import('../member-import');
const { applyBackfill, planBackfill } = await import('./backfill');

const PARIS_FR = 2988507;
const NYC = 5128581;
const TORONTO = 6167865;
const HAMILTON_ON = 5969782;
const PRAGUE = 3067696;

const GROUP = { id: '', slug: 'f07-place-writes', name: 'F7 place writes' };
const ACTOR = { actorSubject: 'email:ada@example.org', actorEmail: 'ada@example.org' };
const NO_CHANGE = { checks: {}, other: '', publicProfile: false };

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
});
after(async () => {
	await geo.close();
	await pool?.end();
});

type Row = { city: string | null; place_id: number | null; country: string | null };

async function member(
	c: pg.PoolClient,
	city: string | null,
	country: string | null,
	place: number | null = null
) {
	const data = { name: 'Ada', ...(city ? { city } : {}), ...(country ? { country } : {}) };
	const { rows } = await c.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, city, place_id, data, status)
		 VALUES ($1, $2, 'Ada', $3, $4, $5::jsonb, 'active') RETURNING id`,
		[GROUP.id, `${crypto.randomUUID()}@example.org`, city, place, JSON.stringify(data)]
	);
	return rows[0].id;
}

async function stored(c: pg.PoolClient, id: string): Promise<Row> {
	const { rows } = await c.query<Row>(
		`SELECT city, place_id, data ->> 'country' AS country FROM member WHERE id = $1`,
		[id]
	);
	return rows[0];
}

const save = (id: string, city: string, placeId?: string) => {
	const u: ProfileUpdate = {
		...NO_CHANGE,
		updates: { city },
		...(placeId === undefined ? {} : { places: { city: placeId } })
	};
	return saveMemberProfile(GROUP as never, { id }, u, ACTOR, { admin: true }).then((n) => ({
		n,
		u
	}));
};

test('F7 R5: a picked place id stores the place, its name as the city and its country', opts, () =>
	geo.run(async (c) => {
		const id = await member(c, 'Pariss', 'Canada');
		const { u } = await save(id, 'Paris, Île-de-France, France', String(PARIS_FR));
		assert.deepEqual(await stored(c, id), { city: 'Paris', place_id: PARIS_FR, country: 'France' });
		assert.equal(u.unmatchedPlace, undefined);
		const { rows } = await c.query(
			`SELECT meta FROM audit_event WHERE target_id = $1 AND action = 'member.updated'`,
			[id]
		);
		assert.deepEqual(rows[0].meta.place, { before: null, after: PARIS_FR });
	})
);

test('F7 R5: typed text that names one place is linked as a pick would be', opts, () =>
	geo.run(async (c) => {
		const id = await member(c, null, null);
		const { u } = await save(id, 'nyc');
		assert.deepEqual(await stored(c, id), {
			city: 'New York City',
			place_id: NYC,
			country: 'United States'
		});
		assert.equal(u.unmatchedPlace, undefined);
		const other = await member(c, null, 'France');
		await save(other, 'Paris');
		assert.deepEqual(await stored(c, other), {
			city: 'Paris',
			place_id: PARIS_FR,
			country: 'France'
		});
	})
);

test('F7 R5: text that names no single place is saved as typed, unlinked, and says so', opts, () =>
	geo.run(async (c) => {
		const id = await member(c, 'Toronto', 'Canada', TORONTO);
		const { n, u } = await save(id, 'Springfield');
		assert.ok(n > 0);
		assert.deepEqual(await stored(c, id), {
			city: 'Springfield',
			place_id: null,
			country: 'Canada'
		});
		assert.equal(u.unmatchedPlace, 'city');
	})
);

test('F7 R5: clearing the field clears the city, the place and the country', opts, () =>
	geo.run(async (c) => {
		const id = await member(c, 'Toronto', 'Canada', TORONTO);
		await save(id, '');
		assert.deepEqual(await stored(c, id), { city: null, place_id: null, country: null });
	})
);

test('F7 R5: a posted id that names no place is refused and nothing is written', opts, () =>
	geo.run(async (c) => {
		const id = await member(c, 'Toronto', 'Canada', TORONTO);
		for (const bad of ['999999999', '-1', 'Paris', '99999999999']) {
			await assert.rejects(
				save(id, 'Somewhere', bad),
				(e) => e instanceof MemberWriteError && e.status === 400 && e.field === 'city'
			);
		}
		assert.deepEqual(await stored(c, id), {
			city: 'Toronto',
			place_id: TORONTO,
			country: 'Canada'
		});
	})
);

test('F7 R5: a CSV import links a city that names one place and keeps the file’s text', opts, () =>
	geo.run(async (c) => {
		const out = await runImport(c, GROUP, ACTOR, {
			text:
				'Email,Name,City,Country\r\n' +
				'linked@example.org,Lin,Toronto,Canada\r\n' +
				'paris@example.org,Par,paris,France\r\n' +
				'loose@example.org,Lou,Springfield,\r\n',
			mode: 'merge',
			apply: true,
			confirmRemovals: null,
			recordPrivateValues: false
		});
		assert.ok(out.ok, JSON.stringify(out));
		const { rows } = await c.query(
			`SELECT email::text AS email, city, place_id FROM member WHERE group_id = $1 ORDER BY email`,
			[GROUP.id]
		);
		assert.deepEqual(rows, [
			{ email: 'linked@example.org', city: 'Toronto', place_id: TORONTO },
			{ email: 'loose@example.org', city: 'Springfield', place_id: null },
			{ email: 'paris@example.org', city: 'paris', place_id: PARIS_FR }
		]);
	})
);

// applyBackfill's pool, on the fixture's client: each group transaction is a
// savepoint, and `failAudit` makes the audit insert throw.
function poolOn(c: pg.PoolClient, failAudit = false) {
	const map: Record<string, string> = {
		BEGIN: 'SAVEPOINT backfill',
		COMMIT: 'RELEASE SAVEPOINT backfill',
		ROLLBACK: 'ROLLBACK TO SAVEPOINT backfill'
	};
	return {
		connect: async () => ({
			query: (text: string, values?: unknown[]) => {
				if (failAudit && /INSERT INTO audit_event/.test(text)) {
					return Promise.reject(new Error('injected audit failure'));
				}
				return c.query(map[text] ?? text, values);
			},
			release: () => {}
		})
	};
}

async function backfillCast(c: pg.PoolClient) {
	return {
		hamilton: await member(c, 'Hamilton', 'Canada'),
		toronto: await member(c, 'Toronto', 'Canada'),
		prague: await member(c, 'Prague', 'Czech Republic'),
		cambridge: await member(c, 'Cambridge', 'United States'),
		paris: await member(c, 'Paris', null),
		atlantis: await member(c, 'Atlantis', 'Greece'),
		picked: await member(c, 'Paris', 'United States', PARIS_FR)
	};
}

const backfillAudits = async (c: pg.PoolClient) =>
	(
		await c.query(
			`SELECT category, action, meta FROM audit_event
			  WHERE group_id = $1 AND action = 'location.backfill'`,
			[GROUP.id]
		)
	).rows;

test('F7 R6: the backfill dry run reports every city and writes nothing', opts, () =>
	geo.run(async (c) => {
		const cast = await backfillCast(c);
		const plan = await planBackfill(c, { countryKey: 'country', group: GROUP.slug });
		assert.deepEqual(plan.counts, { matched: 3, ambiguous: 1, unmatched: 2 });
		const by = (o: string) =>
			plan.cities
				.filter((x) => x.outcome === o)
				.map((x) => `${x.city}/${x.country}:${x.memberIds.length}`)
				.sort();
		assert.deepEqual(by('ambiguous'), ['Cambridge/United States:1']);
		assert.deepEqual(by('unmatched'), ['Atlantis/Greece:1', 'Paris/:1']);
		for (const id of Object.values(cast).slice(0, -1)) {
			assert.equal((await stored(c, id)).place_id, null);
		}
		assert.deepEqual(await backfillAudits(c), []);
	})
);

test('F7 R6: --apply links only the unambiguous members, in one audited transaction', opts, () =>
	geo.run(async (c) => {
		const cast = await backfillCast(c);
		const before = await Promise.all(Object.values(cast).map((id) => stored(c, id)));
		const plan = await planBackfill(c, { countryKey: 'country', group: GROUP.slug });
		assert.equal(await applyBackfill(poolOn(c), plan), 3);
		const after = await Promise.all(Object.values(cast).map((id) => stored(c, id)));
		assert.deepEqual(
			after.map((r) => r.place_id),
			[HAMILTON_ON, TORONTO, PRAGUE, null, null, null, PARIS_FR]
		);
		assert.deepEqual(
			after.map((r) => [r.city, r.country]),
			before.map((r) => [r.city, r.country]),
			'the city text and the country are left as they were'
		);
		assert.deepEqual(await backfillAudits(c), [
			{
				category: 'content',
				action: 'location.backfill',
				meta: { linked: 3, fromOther: 0, fromCity: 3 }
			}
		]);
	})
);

test('F7 R6: an audit failure rolls the group’s links back', opts, () =>
	geo.run(async (c) => {
		const cast = await backfillCast(c);
		const plan = await planBackfill(c, { countryKey: 'country', group: GROUP.slug });
		await assert.rejects(applyBackfill(poolOn(c, true), plan), /injected audit failure/);
		assert.equal((await stored(c, cast.hamilton)).place_id, null);
		assert.equal((await stored(c, cast.toronto)).place_id, null);
		assert.deepEqual(await backfillAudits(c), []);
	})
);

test('review R5: a CSV country change resolves the unchanged city against its new country', opts, () =>
  geo.run(async c => {
    const id = await member(c, 'Paris', 'France', PARIS_FR);
    const { rows: [row] } = await c.query('SELECT email::text FROM member WHERE id = $1', [id]);
    const out = await runImport(c, GROUP, ACTOR, {
      text: 'Email,Name,City,Country\r\n' + row.email + ',Ada,Paris,United States\r\n',
      mode: 'merge', apply: true, confirmRemovals: null, recordPrivateValues: false
    });
    assert.ok(out.ok, JSON.stringify(out));
    assert.deepEqual(await stored(c, id), { city: 'Paris', country: 'United States', place_id: 4717560 });
  })
);

test('review R5: clearing a legacy column clears the city even when its JSON field is absent', opts, () =>
  geo.run(async c => {
    const id = await member(c, 'Toronto', 'Canada', TORONTO);
    await c.query("UPDATE member SET data = data - 'city' WHERE id = $1", [id]);
    await save(id, '');
    assert.deepEqual(await stored(c, id), { city: null, country: null, place_id: null });
  })
);

test('review R5: a nonexistent posted place id is refused even beside empty text', opts, () =>
  geo.run(async c => {
    const id = await member(c, 'Toronto', 'Canada', TORONTO);
    await assert.rejects(save(id, '', '999999999'),
      (e: unknown) => e instanceof MemberWriteError && e.status === 400);
    assert.deepEqual(await stored(c, id), { city: 'Toronto', country: 'Canada', place_id: TORONTO });
  })
);

test('review R6: a changed unlinked city cannot receive the stale backfill plan', opts, () =>
  geo.run(async c => {
    const id = await member(c, 'Toronto', 'Canada');
    const plan = await planBackfill(c, { countryKey: 'country', group: GROUP.slug });
    await save(id, 'Atlantis');
    assert.equal((await stored(c, id)).place_id, null);
    await applyBackfill(poolOn(c), plan);
    assert.deepEqual(await stored(c, id), { city: 'Atlantis', country: 'Canada', place_id: null });
  })
);

test('review R4: a ligature and its folded text return the same fixture places', opts, () =>
  geo.run(async c => {
    const { searchPlaces } = await import('./places');
    const ascii = await searchPlaces(c, 'ae');
    assert.ok(ascii.some(p => p.id === NYC), 'Aebura is a real NYC alternate in the fixture');
    assert.deepEqual(await searchPlaces(c, 'æ'), ascii);
  })
);
