import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('review R5: the branch holds a documentation regression test for B40.5', () => {
  const paths = execFileSync('git', ['ls-files', '--', '*.test.ts', '*.test.mjs'], { encoding: 'utf8' }).trim().split('\n');
  const mapped = paths.filter((path) => {
    const source = readFileSync(path, 'utf8');
    return /test\(\s*['"`]B40\.5:/.test(source) && source.includes('docs/features.md');
  });
  assert.ok(mapped.length > 0, 'R5 has no mapped test that consumes docs/features.md');
});

