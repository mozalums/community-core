import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const root = process.cwd();
const require = createRequire(resolve(root, 'package.json'));
const { Pool } = require('pg');
const source = (path) => import(pathToFileURL(resolve(root, path)).href);
const { MIGRATIONS, migrateGated } = await source('src/lib/server/migrations.ts');
const { MAX_RETIRED_USERNAMES } = await source('src/lib/server/member-write-core.ts');

const url = process.env.AUDIT_TEST_DATABASE_URL;
test('B44 review R2: migration 23 requires stopped legacy writers before trimming',
  { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' }, async () => {
  const control = new Pool({ connectionString: url });
  const databaseName = `b44_cutover_${randomBytes(5).toString('hex')}`;
  await control.query(`CREATE DATABASE ${databaseName}`);
  const database = new URL(url);
  database.pathname = `/${databaseName}`;
  const pool = new Pool({ connectionString: database.href });
  let oldWriter;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE TABLE schema_migrations (
        version int PRIMARY KEY, name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
      for (const migration of MIGRATIONS.filter((m) => m.version <= 22)) {
        if (migration.run) await migration.run(client);
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations(version, name) VALUES ($1, $2)',
          [migration.version, migration.name]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const { rows: [group] } = await pool.query(
      `INSERT INTO "group" (slug, name) VALUES ('b44-upgrade-review', 'Review') RETURNING id`);
    const { rows: [member] } = await pool.query(
      `INSERT INTO member (group_id, email, ident_subject, username)
       VALUES ($1, 'upgrade@b44.example.org', 'email:upgrade@b44.example.org', 'current-name')
       RETURNING id`, [group.id]);
    const retired = Array.from({ length: MAX_RETIRED_USERNAMES + 2 }, (_, i) => `retired-${i + 1}`);
    for (let i = 0; i < retired.length; i++) {
      await pool.query(
        `INSERT INTO member_username_retired(group_id, member_id, username, retired_at)
         VALUES ($1, $2, $3, '2026-01-01'::timestamptz + $4::int * interval '1 hour')`,
        [group.id, member.id, retired[i], i]);
    }
    oldWriter = await pool.connect();
    await assert.rejects(migrateGated(pool, undefined), /migration 23.*stopped/i,
      'the deploy must not commit the one-time trim while legacy writers can retire uncapped names');
    const { rows } = await pool.query('SELECT version FROM schema_migrations WHERE version > 22');
    assert.equal(rows.length, 0, 'a refused cutover must leave the migration ledger unchanged');
    const { rows: holdings } = await pool.query(
      'SELECT username::text AS username FROM member_username_retired WHERE member_id = $1 ORDER BY retired_at',
      [member.id]);
    assert.deepEqual(holdings.map((r) => r.username), retired,
      'a refused cutover must leave the original names intact');

  } finally {
    oldWriter?.release();
    await pool.end();
    await control.query(`DROP DATABASE ${databaseName}`);
    await control.end();
  }
});
