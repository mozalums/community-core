import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';

type ProbeCluster = { url: string; neighbor: string };
const probe: ProbeCluster | null = process.env.F2_REVIEW_CLUSTER_URL
  ? { url: process.env.F2_REVIEW_CLUSTER_URL, neighbor: 'repo_access_pg_test' }
  : null;

// Use a disposable cluster exclusively assigned to this probe. The named
// neighbor simulates another run's database, outside AUDIT_TEST_DATABASE_URL.
test('review2: database tests preserve an existing database outside the configured test database',
  { skip: probe ? false : 'F2_REVIEW_CLUSTER_URL unset' }, async () => {
    const admin = new pg.Client({ connectionString: probe!.url });
    await admin.connect();
    let created = false;
    try {
      const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [probe!.neighbor]);
      assert.equal(existing.rowCount, 0, 'probe needs an unused disposable cluster');
      await admin.query(`CREATE DATABASE ${probe!.neighbor}`);
      created = true;
      const neighborUrl = new URL(probe!.url);
      neighborUrl.pathname = `/${probe!.neighbor}`;
      const neighbor = new pg.Client({ connectionString: neighborUrl.toString() });
      await neighbor.connect();
      await neighbor.query('CREATE TABLE review_sentinel (value text)');
      await neighbor.query("INSERT INTO review_sentinel VALUES ('keep me')");
      await neighbor.end();
      const childEnv: NodeJS.ProcessEnv = { ...process.env, SKIN_DIR: 'skin/default', AUDIT_TEST_DATABASE_URL: probe!.url };
      delete childEnv.NODE_TEST_CONTEXT;
      const result = await promisify(execFile)(process.execPath, [
        '--import', 'tsx', '--import', './src/lib/skin/register-node.ts',
        '--experimental-test-module-mocks', '--test', '--test-timeout=120000',
        '--test-name-pattern=^pg R2:', 'src/lib/server/repo-access.pg.test.ts'
      ], { env: childEnv,
           timeout: 120000, maxBuffer: 1024 * 1024 });
      assert.match(result.stdout, /# fail 0/);
      const preserved = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [probe!.neighbor]);
      assert.equal(preserved.rowCount, 1,
        'repo-access.pg.test.ts deleted a pre-existing database outside AUDIT_TEST_DATABASE_URL');
      const check = new pg.Client({ connectionString: neighborUrl.toString() });
      await check.connect();
      try {
        assert.deepEqual((await check.query('SELECT value FROM review_sentinel')).rows, [{ value: 'keep me' }]);
      } finally { await check.end(); }
    } finally {
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${probe!.neighbor} WITH (FORCE)`);
      await admin.end();
    }
  });
