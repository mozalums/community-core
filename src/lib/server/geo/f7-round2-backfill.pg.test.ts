import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { BACKFILL_FIELDS, fieldSchemaWith } from '../field-schema-fake';
import { geoFixture } from './geo-fixture';

mock.module('$lib/server/field-schema', {
  namedExports: fieldSchemaWith(BACKFILL_FIELDS)
});
const { migrate } = await import('../migrations');
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({connectionString:url,max:2}) : null;
const geo = geoFixture(pool);
let current: pg.PoolClient;
let finished: () => void;
mock.module('../../../../scripts/db', {namedExports: {
  scriptPool: () => ({
    query: (text: string, values?: unknown[]) => current.query(text,values),
    connect: async () => ({
      query: (text: string, values?: unknown[]) => current.query(({
        BEGIN:'SAVEPOINT backfill_cli', COMMIT:'RELEASE SAVEPOINT backfill_cli',
        ROLLBACK:'ROLLBACK TO SAVEPOINT backfill_cli'
      } as Record<string,string>)[text] ?? text, values),
      release() {}
    }),
    end: async () => finished()
  })
}});

before(async () => { if (pool) { await migrate(pool); await geo.open(); } });
after(async () => { await geo.close(); await pool?.end(); });

test('round2 R6 R8: the CLI links Other place first and rewrites only the city copies', opts, () => geo.run(async c => {
  current = c;
  const slug = `f7-round2-${crypto.randomUUID()}`;
  const {rows:[group]} = await c.query('INSERT INTO "group" (slug,name) VALUES ($1,$1) RETURNING id',[slug]);
  const {rows:[member]} = await c.query(`INSERT INTO member (group_id,email,name,city,data,status)
    VALUES ($1,'round2@example.org','Ada','Toronto',$2::jsonb,'active') RETURNING id`,
    [group.id,JSON.stringify({city:'Toronto',country:'Canada',town:'Hamilton'})]);
  const savedArgv = process.argv;
  const lines: string[] = [];
  const logger = mock.method(console,'log',(...args: unknown[]) => lines.push(args.join(' ')));
  try {
    const done = new Promise<void>(resolve => { finished = resolve; });
    process.argv = [process.execPath,'scripts/geonames-backfill.ts','--group',slug,'--apply'];
    await import('../../../../scripts/geonames-backfill');
    await done;
  } finally { process.argv = savedArgv; logger.mock.restore(); }
  const {rows:[row]} = await c.query(`SELECT city,place_id,data->>'city' AS city_field,
    data->>'town' AS other,data->>'country' AS country FROM member WHERE id=$1`,[member.id]);
  assert.deepEqual(row, {
    city:'Hamilton',place_id:5969782,city_field:'Hamilton',other:'Hamilton',country:'Canada'
  }, lines.join('\n'));
}));

test('round2 R6 R8: --other-field accepts a key absent from the skin and skips it', opts, () => {
  const u = new URL(url!);
  const result = spawnSync(process.execPath, [
    '--import','tsx','--import','./src/lib/skin/register-node.ts',
    'scripts/geonames-backfill.ts','--group',`absent-${crypto.randomUUID()}`,
    '--other-field','missingFromSkin'
  ], {encoding:'utf8',env:{...process.env,SKIN_DIR:'skin/default',
    POSTGRES_HOST:u.hostname,POSTGRES_PORT:u.port,POSTGRES_DATABASE:u.pathname.slice(1),
    POSTGRES_USER:u.username,POSTGRES_PASSWORD:u.password,POSTGRES_SSL:'false',
    POSTGRES_SSL_INSECURE:'false',POSTGRES_SSL_CA:''
  }});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/dry run: nothing written/);
});
