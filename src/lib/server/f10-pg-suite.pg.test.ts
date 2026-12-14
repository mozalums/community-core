import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

type SuiteRun = { status: number | null; stdout: string; stderr: string };

test('F10: the PostgreSQL repo-access authorization checks pass after the status change', {
  skip: process.env.AUDIT_TEST_DATABASE_URL ? false : 'AUDIT_TEST_DATABASE_URL unset'
}, () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result: SuiteRun = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/lib/skin/register-node.ts',
    '--experimental-test-module-mocks', '--test',
    '--test-name-pattern', '^(F3 R8: an admin of another group|audit F3 R8: another group admin)',
    'src/lib/server/repo-access-requests.pg.test.ts'
  ], { encoding: 'utf8', env, timeout: 60000 });
  const output = result.stdout + result.stderr;
  assert.match(output, /# tests 2\b/, output);
  assert.match(output, /# skipped 0\b/, output);
  assert.equal(result.status, 0, output);
});
