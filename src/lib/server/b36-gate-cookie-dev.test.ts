import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import type { Handle } from '@sveltejs/kit';

// Dev sets the gate cookie under the same name and never scoped it to the
// apex, so an expiry here would delete the gate pass the visitor just earned.
delete process.env.SESSION_COOKIE_NAME;
process.env.SITE_GATE = 'password';
process.env.SITE_GATE_PASSWORD = 'dev fixture';

register(
	'data:text/javascript,' +
		encodeURIComponent(`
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
`),
	import.meta.url
);

mock.module('$lib/server/redis', {
	namedExports: { redis: { get: async () => null, del: async () => 0 } }
});
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('@sveltejs/kit/hooks', {
	namedExports: {
		sequence:
			(...handlers: Handle[]): Handle =>
			({ event, resolve }) =>
				handlers.reduceRight<(e: typeof event) => Response | Promise<Response>>(
					(next, handler) => (e) => handler({ event: e, resolve: next }),
					resolve
				)(event)
	}
});

const { handle } = await import('../../hooks.server');
const { APEX_SESSION_COOKIE_NAME } = await import('./session-store');

test('B36: dev never sends an apex-scoped expiry for the gate cookie', async () => {
	assert.equal(APEX_SESSION_COOKIE_NAME, null);
	const url = new URL('http://localhost:5173/');
	const deleted: string[] = [];
	const response = await handle({
		event: {
			url,
			request: new Request(url, { headers: { cookie: 'community_gate=1.old' } }),
			route: { id: '/' },
			locals: {},
			cookies: {
				get: (name: string) => (name === 'community_gate' ? '1.old' : undefined),
				delete: (name: string) => deleted.push(name)
			}
		} as never,
		resolve: async () => {
			throw new Error('the password gate should answer');
		}
	});
	assert.match(await response.text(), /gate-password/);
	assert.deepEqual(deleted, []);
	assert.deepEqual(
		response.headers.getSetCookie().filter((line) => /;\s*Domain=/i.test(line)),
		[]
	);
});
