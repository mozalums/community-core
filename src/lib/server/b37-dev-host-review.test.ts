import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import type { Handle } from '@sveltejs/kit';

delete process.env.ORIGIN;
delete process.env.SESSION_COOKIE_NAME;
delete process.env.SITE_GATE;
process.env.PUBLIC_BASE_DOMAIN = 'b37.example';

register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = true; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }
`), import.meta.url);

mock.module('$lib/server/redis', { namedExports: { redis: {} } });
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

test('review R2: dev without ORIGIN cannot trust a forged Host', async () => {
  const url = new URL('http://foreign.localhost:5173/healthz');
  const request = new Request(url, {
    method: 'POST',
    headers: {
      host: url.host,
      origin: url.origin,
      'content-type': 'application/json'
    },
    body: '{}'
  });
  let reached = false;
  const response = await handle({
    event: {
      url, request, route: { id: '/healthz' }, locals: {},
      cookies: { get: () => undefined }
    } as never,
    resolve: async () => { reached = true; return new Response('handler'); }
  });
  assert.equal(response.status, 403);
  assert.equal(reached, false);
});
