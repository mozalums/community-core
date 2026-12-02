import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import type { Handle } from '@sveltejs/kit';

process.env.SESSION_COOKIE_NAME = '__Host-';
process.env.SITE_GATE = 'password';
process.env.SITE_GATE_PASSWORD = 'review fixture';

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

mock.module('$lib/server/redis', {
  namedExports: { redis: { get: async () => null, del: async () => 0 } }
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
const { SESSION_COOKIE_NAME } = await import('./session-store');
const { APP_APEX_DOMAIN } = await import('../site');

test('B36 review R4: a prefix-only session name still expires the old gate cookie', async () => {
  assert.equal(SESSION_COOKIE_NAME, '__Host-');
  const url = new URL(`https://www.${APP_APEX_DOMAIN}/`);
  const response = await handle({
    event: {
      url,
      request: new Request(url, { headers: { cookie: 'community_gate=1.old' } }),
      route: { id: '/' },
      locals: {},
      cookies: {
        get: (name: string) => name === 'community_gate' ? '1.old' : undefined,
        delete: () => {}
      }
    } as never,
    resolve: async () => { throw new Error('the password gate should answer'); }
  });
  assert.match(await response.text(), /gate-password/);
  const lines = response.headers.getSetCookie();
  assert.equal(lines.filter((line) => {
    const [pair, ...attrs] = line.split(/;\s*/);
    return pair === 'community_gate=' &&
      ['Path=/', 'Max-Age=0', `Domain=.${APP_APEX_DOMAIN}`].every((a) => attrs.includes(a));
  }).length, 1, `old gate expiry missing: ${JSON.stringify(lines)}`);
});
