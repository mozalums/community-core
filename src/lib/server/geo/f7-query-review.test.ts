import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchPlaces } from './places';

test('review R4: text that folds to one character asks no database query', async () => {
  const calls: string[] = [];
  const client = { query: async (sql: string) => { calls.push(sql); return {rows:[{f:'a'}],rowCount:1}; } };
  assert.deepEqual(await searchPlaces(client, 'á́'), []);
  assert.deepEqual(calls, []);
});
