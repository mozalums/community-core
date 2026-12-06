import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {}, repo_access: { repo: 'example/skin' } } };
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === '$skin/skin.yaml') return {
      url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(skinModuleSource(on))}), shortCircuit: true
    };
    return next(specifier, context);
  }
`));
mock.module('$lib/server/postgres', { namedExports: {
  pgPool: () => ({ connect: async () => { throw new Error('no database in timer test'); } })
} });
mock.module('$lib/server/log', { namedExports: {
  log: { debug() {}, info() {}, warn() {}, error() {} }
} });
globalThis.fetch = (async () => { throw new Error('network forbidden'); }) as typeof fetch;
const { startRepoAccessSync } = await import('./repo-access');
type Scheduled = { run: () => void; delay: number };

test('review R5: the hourly sync schedules its next run within one hour', () => {
  const timeouts: Scheduled[] = [];
  const intervals: Scheduled[] = [];
  const handle = { unref() { return this; } };
  const timeout = mock.method(globalThis, 'setTimeout', (run: () => void, delay: number) => {
    timeouts.push({ run, delay });
    return handle;
  });
  const interval = mock.method(globalThis, 'setInterval', (run: () => void, delay: number) => {
    intervals.push({ run, delay });
    return handle;
  });
  const random = mock.method(Math, 'random', () => 0.9);
  try {
    startRepoAccessSync({});
    assert.equal(timeouts.length, 1);
    timeouts[0].run();
    assert.equal(intervals.length, 1);
    assert.ok(intervals[0].delay <= 60 * 60 * 1000,
      `next sync scheduled in ${intervals[0].delay} ms, more than one hour`);
  } finally {
    timeout.mock.restore();
    interval.mock.restore();
    random.mock.restore();
  }
});
