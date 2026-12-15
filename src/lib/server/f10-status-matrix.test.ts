import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

type MatrixRun = { status: number | null; stdout: string; stderr: string };

test('F10 R9: the route matrix detects HTTP 500 on every admitted admin page load', () => {
  const dir = mkdtempSync(resolve('.f10-status-review-'));
  try {
    const original = readFileSync('src/lib/server/route-guards.test.ts', 'utf8');
    const needle = 'run: mod.load as Handler';
    assert.ok(original.includes(needle), 'Locate the discovered load handler before running this probe');
    const mutated = original
      .replace("new URL('../../routes/', import.meta.url)", `new URL(${JSON.stringify(pathToFileURL(resolve('src/routes') + '/').href)})`)
      .replace(needle, 'run: async (event) => { await mod.load(event); return new Response("Injected page failure", { status: 500 }); }');
    const path = join(dir, 'matrix.test.ts');
    writeFileSync(path, mutated);
    const env: NodeJS.ProcessEnv = { ...process.env, SKIN_DIR: 'skin/default' };
    delete env.NODE_TEST_CONTEXT;
    const result: MatrixRun = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', './src/lib/skin/register-node.ts',
      '--experimental-test-module-mocks', '--test', '--test-name-pattern', '^F10 .* load as ', path
    ], { encoding: 'utf8', env, timeout: 30000 });
    assert.match(result.stdout, /# tests 32\b/, result.stdout + result.stderr);
    assert.notEqual(result.status, 0,
      'The matrix accepted injected HTTP 500 responses on all admitted page loads.\n' + result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
