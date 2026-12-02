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
const { MIGRATIONS, migrate, migrateGated } = await source('src/lib/server/migrations.ts');
const { MAX_RETIRED_USERNAMES } = await source('src/lib/server/member-write-core.ts');
const oldRoot = process.env.B44_PREVIOUS_ROOT;
const url = process.env.AUDIT_TEST_DATABASE_URL;

test('B44 review R2: the upgrade cannot leave a live old writer able to restore a permanent hoard',
  { skip: url && oldRoot ? false : 'AUDIT_TEST_DATABASE_URL or B44_PREVIOUS_ROOT unset' }, async () => {
  const { setUsernameIn: oldSetUsernameIn } = await import(
    pathToFileURL(resolve(oldRoot, 'src/lib/server/member-write-core.ts')).href);
  const control = new Pool({ connectionString: url });
  const databaseName = `b44_online_${randomBytes(5).toString('hex')}`;
  await control.query(`CREATE DATABASE ${databaseName}`);
  const database = new URL(url);
  database.pathname = `/${databaseName}`;
  const pool = new Pool({ connectionString: database.href });
  let writer;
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
      `INSERT INTO "group" (slug, name) VALUES ('b44-online-review', 'Review') RETURNING id, slug`);
    const { rows: [member] } = await pool.query(
      `INSERT INTO member (group_id, email, ident_subject, username)
       VALUES ($1, 'online@b44.example.org', 'email:online@b44.example.org', 'current-name')
       RETURNING id`, [group.id]);
    for (let i = 1; i <= MAX_RETIRED_USERNAMES + 2; i++) {
      await pool.query(
        `INSERT INTO member_username_retired(group_id, member_id, username, retired_at)
         VALUES ($1, $2, $3, '2026-01-01'::timestamptz + $4::int * interval '1 hour')`,
        [group.id, member.id, `retired-${i}`, i]);
    }
    writer = await pool.connect();
    // deploy.sh migrates while the old app is still serving, then builds and replaces it.
    try {
      await migrateGated(pool, undefined);
    } catch (error) {
      assert.match(String(error), /stopped/i, 'the migration must refuse for the cutover, not an unrelated failure');
      const { rows } = await pool.query('SELECT version FROM schema_migrations WHERE version > 22');
      assert.equal(rows.length, 0, 'refusal must leave the ledger unchanged');
      return;
    }
    const { rows: [{ count: trimmed }] } = await pool.query(
      'SELECT count(*)::int AS count FROM member_username_retired WHERE member_id = $1', [member.id]);
    assert.equal(trimmed, MAX_RETIRED_USERNAMES, 'fixture must first show the migration trimmed the hoard');
    await writer.query('BEGIN');
    try {
      await oldSetUsernameIn(writer, {
        group, memberId: member.id, next: 'after-migrate', field: 'username',
        actor: { actorEmail: 'online@b44.example.org', actorSubject: 'email:online@b44.example.org' }
      });
      await writer.query('COMMIT');
    } catch (error) {
      await writer.query('ROLLBACK');
      throw error;
    }
    writer.release();
    writer = undefined;
    // The replacement's boot calls migrate again, but migration 23 is already recorded.
    await migrate(pool);
    const { rows } = await pool.query(
      'SELECT username::text AS username FROM member_username_retired WHERE member_id = $1 ORDER BY retired_at',
      [member.id]);
    assert.ok(rows.length <= MAX_RETIRED_USERNAMES,
      `upgrade left ${rows.length} retired names (cap ${MAX_RETIRED_USERNAMES}): ${rows.map((r) => r.username).join(', ')}`);
  } finally {
    writer?.release();
    await pool.end();
    await control.query(`DROP DATABASE ${databaseName}`);
    await control.end();
  }
});
