import assert from 'node:assert/strict';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {} } };
register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }
`));

const database = process.env.AUDIT_TEST_DATABASE_URL;
const pool = database ? new pg.Pool({ connectionString: database, max: 4 }) : null;
const opts = { skip: database ? false : 'AUDIT_TEST_DATABASE_URL unset' };
mock.module('$lib/server/postgres', { namedExports: {
  pgPool: () => pool,
  query: (text: string, values?: unknown[]) => pool!.query(text, values),
  withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
    const c = await pool!.connect();
    try {
      await c.query('BEGIN');
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally { c.release(); }
  }
}});
mock.module('$lib/server/redis', { namedExports: { redis: { set: async () => 'OK' } } });
process.env.GITHUB_OAUTH_CLIENT_ID = 'review-client';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'review-secret';
const { migrate } = await import('./migrations');
const { startFlow, flowCookie, REFUSALS } = await import('./github-link');
const callback = await import(pathToFileURL(resolve('src/routes/group/[slug]/members/[id]/github/callback/+page.server.ts')).href);
const { GROUP_LOCK_SQL } = await import('./member-write-core');
let groupId = '';
let memberId = '';
const slug = 'f1-review-owner-race';
const owner = { subject: 'email:original@example.org', email: 'original@example.org' };

before(async () => {
  if (!pool) return;
  await migrate(pool);
  groupId = (await pool.query('INSERT INTO "group" (slug, name) VALUES ($1, $1) RETURNING id', [slug])).rows[0].id;
  memberId = (await pool.query(`INSERT INTO member (group_id, email, ident_subject, name, data, github_user_id, github_login)
    VALUES ($1, $2, $3, 'Owner', '{"name":"Owner"}', 41, 'kept') RETURNING id`, [groupId, owner.email, owner.subject])).rows[0].id;
});
after(async () => {
  if (!pool) return;
  await pool.query('DELETE FROM audit_event WHERE group_id = $1', [groupId]);
  await pool.query('DELETE FROM "group" WHERE id = $1', [groupId]);
  await pool.end();
});

test('F1 review R4: ownership changed during GitHub IO refuses without replacing the link', opts, async () => {
  const path = `/group/${slug}/members/${memberId}/github/callback`;
  const origin = 'https://www.example.org';
  const flow = startFlow({ client: { clientId: 'review-client', clientSecret: 'review-secret' }, memberId,
    subject: owner.subject, returnTo: `/group/${slug}/members/${memberId}/edit`, redirectUri: origin + path });
  const state = new URL(flow.authorizeUrl).searchParams.get('state')!;
  const cookie = flowCookie(false);
  const values = new Map([[cookie.name, flow.cookie]]);
  const originalFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'review-token' });
    if (url === 'https://api.github.com/user') {
      const c = await pool!.connect();
      try {
        await c.query('BEGIN');
        await c.query(GROUP_LOCK_SQL, [groupId]);
        await c.query(`UPDATE member SET email = 'restored@example.org', ident_subject = 'email:restored@example.org',
          identity_epoch = nextval('member_identity_epoch_seq') WHERE id = $1`, [memberId]);
        await c.query('COMMIT');
      } finally { c.release(); }
      return Response.json({ id: 99, login: 'former-owner' });
    }
    throw new Error(`network forbidden: ${url}`);
  }) as typeof fetch;
  let result: unknown;
  try {
    try {
      result = await callback.load({ params: { slug, id: memberId }, locals: { user: owner },
        url: new URL(`${origin}${path}?code=review-code&state=${state}`),
        cookies: { get: (name: string) => values.get(name), delete: (name: string) => values.delete(name) }
      });
    } catch (e) { result = e; }
  } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(fetched, ['https://github.com/login/oauth/access_token', 'https://api.github.com/user']);
  const row = (await pool!.query('SELECT github_user_id::text AS id, github_login AS login FROM member WHERE id = $1', [memberId])).rows[0];
  assert.deepEqual(row, { id: '41', login: 'kept' }, `a stale owner changed the link: ${JSON.stringify(result)}`);
  assert.equal((result as { refusal?: string }).refusal, REFUSALS['not-yours']);
  assert.equal((await pool!.query('SELECT count(*)::int AS n FROM audit_event WHERE group_id = $1', [groupId])).rows[0].n, 0);
});
