import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import type { Handle } from '@sveltejs/kit';

delete process.env.SESSION_COOKIE_NAME;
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
const { issueCookieValue } = await import('./site-gate');
const { APP_APEX_DOMAIN } = await import('../site');
const password = process.env.SITE_GATE_PASSWORD;

async function request(value: string) {
  const url = new URL(`https://www.${APP_APEX_DOMAIN}/`);
  return handle({
    event: {
      url, request: new Request(url, { headers: { cookie: `__Host-community_gate=${value}` } }),
      route: { id: '/' }, locals: {},
      cookies: {
        get: (name: string) => name === '__Host-community_gate' ? value : undefined,
        delete: () => {}
      }
    } as never,
    resolve: async () => new Response('protected app')
  });
}

test('B36 R4: a newly issued gate pass still reaches the app', async () => {
  const response = await request(issueCookieValue(password, 60));
  assert.equal(await response.text(), 'protected app');
});

test('B36 R4: an apex-era gate pass cannot authenticate under the new cookie name', async () => {
  const expiry = String(Math.floor(Date.now() / 1000) + 60);
  // The previous issuer at 23ce719 signed this wire value with this key context.
  const key = createHmac('sha256', password).update('lorem-site-gate-v1').digest();
  const mac = createHmac('sha256', key).update(expiry).digest('base64url');
  const response = await request(`${expiry}.${mac}`);
  assert.match(await response.text(), /gate-password/);
});
