import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.ORIGIN = 'https://www.api-review.example';
process.env.SITE_GATE = process.env.API_REVIEW_GATE ?? 'off';
process.env.SITE_GATE_PASSWORD = 'review-only-password';
delete process.env.SESSION_COOKIE_NAME;
register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }
`), import.meta.url);

const group = {
  id: '00000000-0000-4000-8000-000000000001', slug: 'mine', name: 'Mine',
  status: 'active', landing_md: null, showcase_enabled: false,
  showcase_max: null, showcase_random: false
};
const foreign = { ...group, id: '00000000-0000-4000-8000-000000000002', slug: 'theirs' };
const tokenId = '00000000-0000-4000-8000-000000000003';
const secret = Buffer.alloc(32, 7).toString('base64url');
const token = `cc_${tokenId}_${secret}`;
mock.module('$lib/server/postgres', { namedExports: {
  pgPool: () => assert.fail('unexpected pool access'),
  withTransaction: async () => assert.fail('unexpected mutation'),
  query: async (sql: string, values: unknown[] = []) => {
    if (/FROM api_token WHERE id/.test(sql)) return { rows: values[0] === tokenId ? [{
      id: tokenId, group_id: group.id, name: 'reader', scopes: ['read'],
      secret_hash: createHash('sha256').update(secret).digest(), revoked_at: null
    }] : [] };
    if (/FROM "group" WHERE (slug|id)/.test(sql)) {
      const byId = /WHERE id/.test(sql);
      return { rows: [group, foreign].filter((g) => (byId ? g.id : g.slug) === values[0]) };
    }
    if (/UPDATE api_token SET last_used_at|FROM member\b|FROM member_avatar/.test(sql)) return { rows: [] };
    assert.fail(`unexpected query: ${sql}`);
  }
} });
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/rate-limit', { namedExports: {
  rateLimitKey: (bucket: string, id: string) => `${bucket}:${id}`,
  rateLimited: async () => false,
  hashId: (id: string) => id
} });
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('$lib/server/repo-access', { namedExports: {
  REPO_ACCESS: null, startRepoAccessSync: () => {}, requestRepoSync: () => {}
} });
mock.module('$lib/server/email', { namedExports: { sendMembershipApprovedEmail: async () => {} } });
const user = { id: 'admin', subject: 'email:admin@example.org', email: 'admin@example.org', name: 'Admin', image: '' };
mock.module('$lib/server/session-store', { namedExports: {
  SESSION_COOKIE_NAME: '__Host-community_session',
  APEX_SESSION_COOKIE_NAME: 'community_session',
  RETIRED_COOKIE_NAMES: [],
  SESSION_COOKIE_OPTIONS: { path: '/' },
  APEX_COOKIE_OPTIONS: { path: '/', domain: '.api-review.example' },
  getSession: async () => ({ user, expiresAt: Date.now() + 60000 }),
  deleteUserSessions: async () => assert.fail('a refused denial revoked a session')
} });

const { handle } = await import('../../hooks.server');
const { with_request_store } = await import(pathToFileURL(`${process.cwd()}/node_modules/@sveltejs/kit/src/exports/internal/server.js`).href);
const members = await import('../../routes/api/v1/groups/[slug]/members/+server');
const approve = await import('../../routes/api/v1/groups/[slug]/requests/[id]/approve/+server');

type Probe = { slug?: string; bearer?: boolean; session?: boolean; crossOrigin?: boolean; write?: boolean };
async function request(probe: Probe = {}, throughHooks = true) {
  const slug = probe.slug ?? group.slug;
  const path = probe.write ? 'requests/00000000-0000-4000-8000-000000000004/approve' : 'members';
  const url = new URL(`/api/v1/groups/${slug}/${path}`, process.env.ORIGIN);
  const headers: Record<string, string> = {};
  if (probe.bearer) headers.authorization = `Bearer ${token}`;
  if (probe.session) headers.cookie = '__Host-community_session=sid-admin';
  if (probe.write) {
    headers['content-type'] = 'application/json';
    headers.origin = probe.crossOrigin ? 'https://elsewhere.example' : url.origin;
  }
  const event = {
    url,
    request: new Request(url, { method: probe.write ? 'POST' : 'GET', headers, ...(probe.write ? { body: '{}' } : {}) }),
    params: { slug, id: '00000000-0000-4000-8000-000000000004' },
    route: { id: `/api/v1/groups/[slug]/${probe.write ? 'requests/[id]/approve' : 'members'}` },
    locals: {},
    cookies: { get: (name: string) => probe.session && name === '__Host-community_session' ? 'sid-admin' : undefined, delete: () => {} },
    getClientAddress: () => '192.0.2.1'
  };
  const resolve = (e: unknown) => (probe.write ? approve.POST : members.GET)(e as never);
  const state = { tracing: { record_span: ({ fn }: { fn: (current: object) => unknown }) => fn({}) } };
  return throughHooks
    ? with_request_store({ event, state }, () => handle({ event: event as never, resolve: resolve as never }))
    : resolve(event);
}

test('a token for one group cannot distinguish a foreign group from a missing slug', async () => {
  assert.equal((await request({ bearer: true }, false)).status, 200);
  const existing = await request({ bearer: true, slug: foreign.slug }, false);
  const missing = await request({ bearer: true, slug: 'never-existed' }, false);
  assert.equal(existing.status, 401);
  assert.equal(missing.status, 401, 'a token for mine has not authenticated for never-existed');
  assert.deepEqual(await missing.json(), await existing.json());
});

test('a bearer-only directory request reaches the JSON API through the hooks', async () => {
  const response = await request({ bearer: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { members: [], nextCursor: null });
});

test('a session cookie without a bearer returns the API 401 through the hooks', async () => {
  for (const write of [false, true]) {
    const response = await request({ session: true, write });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  }
});

test('a cross-site session-only API write returns the same API 401', async () => {
  const response = await request({ session: true, write: true, crossOrigin: true });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

if (process.env.API_REVIEW_GATE !== 'password') {
  test('the API keeps bearer and session-only responses with the site gate enabled', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, API_REVIEW_GATE: 'password' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', './src/lib/skin/register-node.ts',
      '--experimental-test-module-mocks', '--test',
      '--test-name-pattern', '^a (bearer-only|session cookie without)',
      fileURLToPath(import.meta.url)
    ], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
