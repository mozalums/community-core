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

async function postFrom(origin: string) {
  const url = new URL('/healthz', origin);
  const request = new Request(url, {
    method: 'POST',
    headers: { host: url.host, origin, 'content-type': 'application/json' },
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
  return { status: response.status, reached };
}

test('R2: vite dev without ORIGIN accepts the port vite.config.ts pins', async () => {
  assert.deepEqual(await postFrom('http://localhost:5870'), { status: 200, reached: true });
});

test('R2: vite dev without ORIGIN refuses localhost on another port', async () => {
  assert.deepEqual(await postFrom('http://localhost:5173'), { status: 403, reached: false });
});
