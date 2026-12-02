import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createRequire, register } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const require = createRequire(resolve(root, 'package.json'));
const source = (path) => import(pathToFileURL(resolve(root, path)).href);
const url = process.env.AUDIT_TEST_DATABASE_URL;
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === '$env/dynamic/private') return {
      url: 'data:text/javascript,export const env = process.env;', shortCircuit: true
    };
    return next(specifier, context);
  }
`));
const { createClient } = require('redis');
const clients = [];
mock.module(require.resolve('redis'), {
  namedExports: {
    createClient: (options) => {
      const client = createClient(options);
      clients.push(client);
      return client;
    }
  }
});

test('B44 review BRANCH-REGRESSION: stalled rename limiter does not block another profile save',
  { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' }, async () => {
  const database = new URL(url);
  Object.assign(process.env, {
    POSTGRES_HOST: database.hostname,
    POSTGRES_PORT: database.port,
    POSTGRES_DATABASE: database.pathname.slice(1),
    POSTGRES_USER: database.username,
    POSTGRES_PASSWORD: database.password,
    POSTGRES_SSL: 'false',
    POSTGRES_SSL_INSECURE: 'false'
  });
  const sockets = new Set();
  let reached;
  const redisReached = new Promise((resolve) => { reached = resolve; });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', reached);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.REDIS_URL = `redis://127.0.0.1:${server.address().port}`;
  const { pgPool, closePool } = await source('src/lib/server/postgres.ts');
  const { migrate } = await source('src/lib/server/migrations.ts');
  const { saveMemberProfile } = await source('src/lib/server/member-edit.ts');
  const { updateMember } = await source('src/lib/server/member-write.ts');
  const pool = pgPool();
  let group;
  let rename;
  let plainSave;
  try {
    await migrate(pool);
    ({ rows: [group] } = await pool.query(
      `INSERT INTO "group" (slug, name) VALUES ('b44-redis-review', 'Review') RETURNING id, slug`));
    const { rows: members } = await pool.query(
      `INSERT INTO member(group_id, email, ident_subject, name, data)
       VALUES ($1, 'alice@b44.example.org', 'email:alice@b44.example.org', 'Alice', '{"name":"Alice"}'),
              ($1, 'bob@b44.example.org', 'email:bob@b44.example.org', 'Bob', '{"name":"Bob"}')
       RETURNING id, email, ident_subject`, [group.id]);
    const alice = members.find((m) => m.email.startsWith('alice'));
    const bob = members.find((m) => m.email.startsWith('bob'));
    const actor = (m) => ({ actorEmail: m.email, actorSubject: m.ident_subject });
    rename = saveMemberProfile(group, alice,
      { updates: {}, checks: {}, other: '', publicProfile: false },
      actor(alice), { admin: false }, 'alice-new');
    await Promise.race([
      redisReached,
      rename,
      delay(5000).then(() => { throw new Error('fixture did not reach the real Redis adapter'); })
    ]);
    plainSave = updateMember(group, bob.id, { name: 'Bob Updated' }, actor(bob), { admin: false });
    const outcome = await Promise.race([
      plainSave.then(() => 'saved'),
      delay(1500).then(() => 'blocked behind the rename')
    ]);
    assert.equal(outcome, 'saved', 'Redis stalled while the rename held the group member-write lock');
  } finally {
    for (const client of clients) if (client.isOpen) client.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await Promise.allSettled([rename, plainSave]);
    if (group) await pool.query('DELETE FROM "group" WHERE id = $1', [group.id]);
    await closePool();
  }
});
