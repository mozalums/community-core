import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';

const fullSnapshot = path.resolve('src/lib/server/geo/places.tsv.gz');
const originalRead = fs.readFileSync;
mock.module('node:fs', {
  namedExports: {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const name = args[0];
      if (typeof name === 'string' && path.resolve(name) === fullSnapshot) {
        throw new Error('R8: snapshot.test.ts must use the small fixture; the full-file check belongs to the single full-snapshot test');
      }
      return originalRead(...args);
    }
  }
});

test('review R8: the ordinary snapshot tests run with only the small fixture available', async () => {
  await assert.doesNotReject(import('./snapshot.test'));
});
