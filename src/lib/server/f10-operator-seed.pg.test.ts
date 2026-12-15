import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { parse, stringify } from 'yaml';

type SeedRun = { status: number | null; stdout: string; stderr: string };
const url = process.env.AUDIT_TEST_DATABASE_URL;

test('F10 R10: seeding an ADMIN_SUBJECTS operator creates no community grant', {
  skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset'
}, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const dir = mkdtempSync(join(tmpdir(), 'f10-operator-seed-'));
  const slug = `f10-operator-${randomUUID()}`;
  const subject = `email:${slug}@example.org`;
  const conn = new URL(url!);
  try {
    cpSync(resolve('skin/default'), dir, { recursive: true });
    const skinFile = join(dir, 'skin.yaml');
    const skin = parse(readFileSync(skinFile, 'utf8'));
    skin.site.default_group = slug;
    writeFileSync(skinFile, stringify(skin));
    const env: NodeJS.ProcessEnv = {
      ...process.env, SKIN_DIR: dir, ADMIN_SUBJECTS: subject,
      POSTGRES_HOST: conn.hostname, POSTGRES_PORT: conn.port || '5432',
      POSTGRES_USER: decodeURIComponent(conn.username),
      POSTGRES_PASSWORD: decodeURIComponent(conn.password),
      POSTGRES_DATABASE: conn.pathname.slice(1), POSTGRES_SSL: 'false',
      POSTGRES_SSL_INSECURE: 'false', LOREM_WRITERS_STOPPED: '1'
    };
    delete env.POSTGRES_SSL_CA;
    delete env.NODE_TEST_CONTEXT;
    const child: SeedRun = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', './src/lib/skin/register-node.ts', 'scripts/seed.ts'
    ], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    const members = await pool.query('SELECT 1 FROM member WHERE email=$1',[subject.slice(6)]);
    assert.equal(members.rowCount, 0, 'the operator must not be a member fixture');
    const grants = await pool.query(`SELECT ga.ident_subject, ga.role FROM group_admin ga
      JOIN "group" g ON g.id=ga.group_id WHERE g.slug=$1 AND ga.ident_subject=$2`,[slug,subject]);
    assert.deepEqual(grants.rows, [],
      'ADMIN_SUBJECTS must not create a persistent community grant; removing the env entry would leave this admin row behind');
  } finally {
    await pool.query('DELETE FROM "group" WHERE slug=$1',[slug]);
    await pool.end();
    rmSync(dir,{recursive:true,force:true});
  }
});
