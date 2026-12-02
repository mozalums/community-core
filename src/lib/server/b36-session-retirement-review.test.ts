import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Handle } from '@sveltejs/kit';

delete process.env.SESSION_COOKIE_NAME;
delete process.env.SITE_GATE;
process.env.LOREM_REDIS_PREFIX = 'b36-review-retirement';

register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }
`), import.meta.url);

const oldId = '6f1b2c3d-4e5a-4b7c-8d9e-0a1b2c3d4e5f';
const oldSession = {
  user: {
    id: 'member-review', subject: 'email:review@example.org',
    email: 'review@example.org', name: 'Review', image: ''
  },
  accessToken: '', idToken: '', profile: {},
  expiresAt: Date.now() + 60_000,
  auth: { method: 'magic-link' as const, at: Date.now() - 1_000 }
};
// This is the key and unchanged SessionData value createSession wrote at 23ce719.
const kv = new Map<string, unknown>([
  [`b36-review-retirement:session:${oldId}`, structuredClone(oldSession)]
]);
mock.module('$lib/server/redis', {
  namedExports: {
    redis: {
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, value: unknown) => { kv.set(key, value); return 'OK'; },
      del: async (...keys: string[]) => keys.reduce((n, key) => n + Number(kv.delete(key)), 0),
      sadd: async () => 1,
      expire: async () => 1
    }
  }
});
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('@sveltejs/kit/hooks', {
  namedExports: {
    sequence: (...handlers: Handle[]): Handle => ({ event, resolve }) =>
      handlers.reduceRight<(e: typeof event) => Response | Promise<Response>>(
        (next, handler) => (e) => handler({ event: e, resolve: next }), resolve
      )(event)
  }
});

const { handle } = await import('../../hooks.server');
const { SESSION_COOKIE_NAME, createSession } = await import('./session-store');
const { APP_APEX_DOMAIN } = await import('../site');
const { get_cookies, add_cookies_to_headers } = await import(
  pathToFileURL('node_modules/@sveltejs/kit/src/runtime/server/cookie.js').href
);

async function request(cookie: string) {
  const url = new URL(`https://www.${APP_APEX_DOMAIN}/`);
  const request = new Request(url, { headers: { cookie } });
  const jar = get_cookies(request, url);
  jar.set_trailing_slash('never');
  const locals = {} as App.Locals;
  const response = await handle({
    event: { url, request, route: { id: '/' }, locals, cookies: jar.cookies } as never,
    resolve: async () => {
      const response = new Response('ok');
      add_cookies_to_headers(response.headers, jar.new_cookies.values());
      return response;
    }
  });
  return { locals, response };
}

test('B36 R3: the old cookie name is rejected and expired', async () => {
  const { locals, response } = await request(`community_session=${oldId}`);
  assert.equal(locals.user, null);
  assert.ok(response.headers.getSetCookie().some((line) =>
    line.startsWith('community_session=;') &&
    line.includes(`Domain=.${APP_APEX_DOMAIN}`) && line.includes('Max-Age=0')
  ));
});

test('B36 R3: a newly issued session still authenticates', async () => {
  const newId = await createSession(structuredClone(oldSession));
  const { locals } = await request(`${SESSION_COOKIE_NAME}=${newId}`);
  assert.equal(locals.user?.subject, oldSession.user.subject);
});

test('B36 R3: an apex-era session cannot authenticate under the new cookie name', async () => {
  const { locals } = await request(`${SESSION_COOKIE_NAME}=${oldId}`);
  assert.equal(locals.user, null, 'a credential issued before the scope migration still authenticates');
  assert.equal(locals.sessionId, null);
});
