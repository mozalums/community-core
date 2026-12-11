import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { migrate } from '../migrations';
import { runImport } from '../member-import';
import { geoFixture } from './geo-fixture';

type LegacyLocation = {
  description: string;
  city: string;
  cityField?: string;
  country: string;
  nextCountry: string;
  expectedPlace: number;
};

const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const geo = geoFixture(pool);
before(async () => { if (pool) { await migrate(pool); await geo.open(); } });
after(async () => { await geo.close(); await pool?.end(); });

const cases: LegacyLocation[] = [
  { description: 'absent JSON city', city: 'Paris', country: 'France', nextCountry: 'Canada', expectedPlace: 6942553 },
  { description: 'stale JSON city', city: 'Paris', cityField: 'Toronto', country: 'France', nextCountry: 'Canada', expectedPlace: 6942553 }
];

for (const scenario of cases) {
  test(`round3 R5: a country-only import resolves the retained city column with ${scenario.description}`, opts, () => geo.run(async c => {
    const slug = `f7-round3-${crypto.randomUUID()}`;
    const { rows: [group] } = await c.query('INSERT INTO "group" (slug, name) VALUES ($1, $1) RETURNING id, slug', [slug]);
    const data = { name: 'Ada', country: scenario.country, ...(scenario.cityField === undefined ? {} : { city: scenario.cityField }) };
    const { rows: [member] } = await c.query(`INSERT INTO member (group_id, email, name, city, data, status, place_id)
      VALUES ($1, 'ada@example.org', 'Ada', $2, $3::jsonb, 'active', 2988507) RETURNING id`,
      [group.id, scenario.city, JSON.stringify(data)]);
    const out = await runImport(c, group, { actorSubject: 'cli:review', actorEmail: null }, {
      text: `Email,Country\r\nada@example.org,${scenario.nextCountry}\r\n`, mode: 'merge', apply: true,
      confirmRemovals: null, recordPrivateValues: false
    });
    assert.ok(out.ok, JSON.stringify(out));
    const { rows: [row] } = await c.query(`SELECT city, data->>'country' AS country, place_id
      FROM member WHERE id = $1`, [member.id]);
    assert.deepEqual(row, { city: scenario.city, country: scenario.nextCountry, place_id: scenario.expectedPlace });
  }));
}
