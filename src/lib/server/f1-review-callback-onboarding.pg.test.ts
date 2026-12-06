import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import pg from 'pg';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {} } };
register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$skin/skin.yaml?raw': 'export default ' + ${JSON.stringify(JSON.stringify(loaded.text))} + ';',
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }
`));
registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.svelte')) return next(url, context);
    const filename = fileURLToPath(url);
    return { format: 'module', shortCircuit: true,
      source: compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' }).js.code };
  }
});

const database = process.env.AUDIT_TEST_DATABASE_URL;
const pool = database ? new pg.Pool({ connectionString: database, max: 4 }) : null;
const opts = { skip: database ? false : 'AUDIT_TEST_DATABASE_URL unset' };
type Visitor = { subject: string; email: string } | null;
let visitor: Visitor = null;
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
mock.module('$lib/server/redis', { namedExports: { redis: {
  get: async () => visitor ? { user: visitor, expiresAt: Date.now() + 3600000 } : null
}} });
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
process.env.GITHUB_OAUTH_CLIENT_ID = 'review-client';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'review-secret';
process.env.ADMIN_SUBJECTS = '';
process.env.SITE_GATE = '';
mock.method(globalThis, 'fetch', async () => { throw new Error('network forbidden'); });

const source = (p: string) => pathToFileURL(resolve(p)).href;
const { migrate } = await import('./migrations');
const { SESSION_COOKIE_NAME } = await import('./session-store');
const { REFUSALS } = await import('./github-link');
const { handle } = await import(source('src/hooks.server.ts'));
const rootLayout = await import(source('src/routes/+layout.server.ts'));
const groupLayout = await import(source('src/routes/group/[slug]/+layout.server.ts'));
const membersLayout = await import(source('src/routes/group/[slug]/members/+layout.server.ts'));
const callback = await import(source('src/routes/group/[slug]/members/[id]/github/callback/+page.server.ts'));
const { default: CallbackPage } = await import(source('src/routes/group/[slug]/members/[id]/github/callback/+page.svelte'));
const { render } = await import('svelte/server');
const { with_request_store } = await import(source('node_modules/@sveltejs/kit/src/exports/internal/server.js'));
const slug = 'f1-audit-callback-onboarding';
let groupId = '';
let memberId = '';
let newcomerId = '';
const newcomer = { subject: 'email:newcomer@example.org', email: 'newcomer@example.org' };

before(async () => {
  if (!pool) return;
  await migrate(pool);
  groupId = (await pool.query('INSERT INTO "group" (slug, name) VALUES ($1, $1) RETURNING id', [slug])).rows[0].id;
  memberId = (await pool.query(`INSERT INTO member (group_id, email, ident_subject, name, data, github_user_id, github_login)
    VALUES ($1, 'owner@example.org', 'email:owner@example.org', 'Owner', '{"name":"Owner"}', 41, 'kept') RETURNING id`, [groupId])).rows[0].id;
  newcomerId = (await pool.query(`INSERT INTO member (group_id, email, name, username, data)
    VALUES ($1, 'newcomer@example.org', 'Newcomer', 'newcomer', '{"name":"Newcomer"}') RETURNING id`, [groupId])).rows[0].id;
});
after(async () => {
  if (!pool) return;
  await pool.query('DELETE FROM audit_event WHERE group_id = $1', [groupId]);
  await pool.query('DELETE FROM "group" WHERE id = $1', [groupId]);
  await pool.end();
});

for (const bound of [true, false]) {
  test(`F1 audit R4: another member ${bound ? 'with a bound identity' : 'on their first group visit'} receives the callback refusal`, opts, async () => {
    visitor = newcomer;
    await pool!.query('UPDATE member SET ident_subject = $2 WHERE id = $1', [newcomerId, bound ? newcomer.subject : null]);
    await pool!.query('DELETE FROM audit_event WHERE group_id = $1', [groupId]);
    const url = new URL(`https://www.example.org/group/${slug}/members/${memberId}/github/callback?code=c&state=s`);
    const values = new Map([[SESSION_COOKIE_NAME, 'review-session']]);
    const event = {
      params: { slug, id: memberId }, locals: {}, url, request: new Request(url),
      route: { id: '/group/[slug]/members/[id]/github/callback' },
      cookies: { get: (name: string) => values.get(name), getAll: () => [...values].map(([name, value]) => ({ name, value })),
        set: (name: string, value: string) => values.set(name, value), delete: (name: string) => values.delete(name) }
    };
    const trace = { tracing: { record_span: ({ fn }: { fn: (s: object) => unknown }) => fn({}) } };
    let result: unknown;
    let pageData: { refusal?: string } | undefined;
    try {
      result = await with_request_store({ event, state: trace } as never, () => handle({ event, resolve: async () => {
        const root = rootLayout.load(event);
        const group = groupLayout.load({ ...event, parent: () => root });
        const members = membersLayout.load({ ...event, parent: async () => ({ ...await root, ...await group }) });
        const page = callback.load(event).then((data: { refusal?: string }) => { pageData = data; return data; });
        const settled = await Promise.allSettled([root, group, members, page]);
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
        return new Response(render(CallbackPage, { props: { data: pageData } as never }).body);
      }}));
    } catch (e) { result = e; }
    const row = (await pool!.query('SELECT github_user_id::text AS id, github_login AS login FROM member WHERE id = $1', [memberId])).rows[0];
    assert.deepEqual(row, { id: '41', login: 'kept' });
    assert.equal((await pool!.query('SELECT count(*)::int AS n FROM audit_event WHERE group_id = $1 AND target_id = $2', [groupId, memberId])).rows[0].n, 0);
    assert.equal(pageData?.refusal, REFUSALS['not-yours']);
    assert.ok(result instanceof Response, `callback did not render: ${JSON.stringify(result)}`);
    assert.equal(result.status, 200);
    assert.ok((await result.text()).includes(REFUSALS['not-yours']));
  });
}

test('F1 audit R4: an ordinary first group visit still opens the welcome editor', opts, async () => {
  await pool!.query('UPDATE member SET ident_subject = NULL WHERE id = $1', [newcomerId]);
  const url = new URL(`https://www.example.org/group/${slug}/members`);
  let result: unknown;
  try {
    result = await groupLayout.load({ params: { slug }, locals: { user: newcomer }, url });
  } catch (e) { result = e; }
  assert.deepEqual({ ...(result as object) }, {
    status: 303, location: `/group/${slug}/members/newcomer/edit?welcome=1`
  });
});
