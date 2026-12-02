import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Handle } from '@sveltejs/kit';

delete process.env.SESSION_COOKIE_NAME;
delete process.env.SITE_GATE;
process.env.LOREM_REDIS_PREFIX = 'b36-review-passkey-seed';
process.env.BASE_URL = 'https://www.f08.localhost:5899';
process.env.PUBLIC_BASE_DOMAIN = 'f08.localhost';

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

type BrowserSeed = {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
};

const kv = new Map<string, unknown>();
let seeded: BrowserSeed[] = [];
let destination = '';
const stop = new Error('stop before browser navigation');

mock.module('pg', {
  defaultExport: {
    Client: class {
      async connect() {}
      async query() { return { rows: [{ id: 'review-group' }] }; }
    }
  }
});
mock.module('redis', {
  namedExports: {
    createClient: () => ({
      connect: async () => {},
      set: async (key: string, value: string) => { kv.set(key, JSON.parse(value)); }
    })
  }
});
mock.module('../../../scripts/chromium.ts', {
  namedExports: {
    launchChromium: async () => ({
      newContext: async () => ({
        newPage: async () => ({
          goto: async (url: string) => { destination = url; throw stop; }
        }),
        newCDPSession: async () => ({ send: async () => {} }),
        route: async () => {},
        addCookies: async (cookies: BrowserSeed[]) => { seeded = cookies; }
      })
    })
  }
});
mock.module('$lib/server/redis', {
  namedExports: { redis: { get: async (key: string) => kv.get(key) ?? null, del: async () => 0 } }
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

await assert.rejects(import('../../../scripts/f08-passkey-e2e.mts'), (error) => error === stop);
assert.equal(seeded.length, 1);
const { handle } = await import('../../hooks.server');
const { SESSION_COOKIE_NAME } = await import('./session-store');
const { get_cookies } = await import(
  pathToFileURL('node_modules/@sveltejs/kit/src/runtime/server/cookie.js').href
);

async function request(name: string) {
  const url = new URL(destination);
  const request = new Request(url, { headers: { cookie: `${name}=${seeded[0].value}` } });
  const jar = get_cookies(request, url);
  jar.set_trailing_slash('never');
  const locals = {} as App.Locals;
  let redirect: unknown;
  try {
    await handle({
      event: {
        url, request, route: { id: '/group/[slug]/members/[id]/edit' },
        locals, cookies: jar.cookies
      } as never,
      resolve: async () => new Response('member edit')
    });
  } catch (error) {
    redirect = error;
  }
  return { locals, redirect };
}

test('B36 review: the browser script seeds a session the production app can load', async () => {
  const { locals, redirect } = await request(SESSION_COOKIE_NAME);
  assert.equal(redirect, undefined);
  assert.equal(locals.user?.subject, 'email:passkey-e2e@example.org');
});

test('B36 review: the browser script presents that session under the accepted default name', async () => {
  const { locals, redirect } = await request(seeded[0].name);
  assert.equal(locals.user?.subject, 'email:passkey-e2e@example.org',
    `script injected ${seeded[0].name}; app expects ${SESSION_COOKIE_NAME}; result ${JSON.stringify(redirect)}`);
});

test('B36 review: the browser script seeds a Secure cookie on the exact app host', () => {
  const cookie = seeded[0];
  const app = new URL(process.env.BASE_URL!);
  assert.ok(cookie.url ? new URL(cookie.url).hostname === app.hostname : cookie.domain === app.hostname,
    `script cookie reaches more than the app host: ${JSON.stringify(cookie)}`);
  const secure = cookie.secure ?? (cookie.url ? new URL(cookie.url).protocol === 'https:' : false);
  assert.equal(secure, true, '__Host- cookies require Secure');
});
