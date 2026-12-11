import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, before, mock, test } from 'node:test';
import { isHttpError, isRedirect, type Handle } from '@sveltejs/kit';
import pg from 'pg';
import { geoFixture } from '$lib/server/geo/geo-fixture';

// The place picker's endpoint. The directory gate is stubbed per caller; the
// search is the real one, over the fixture gazetteer in a rolled-back
// transaction, so it needs Postgres:
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
//
// The guest refusal is the hooks' own, driven through the real handle.

register(
	'data:text/javascript,' +
		encodeURIComponent(`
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
`),
	import.meta.url
);

const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
const geo = geoFixture(pool);

const queries: string[] = [];
mock.module('$lib/server/postgres', {
	namedExports: {
		...geo.postgres,
		query: (text: string, values?: unknown[]) => {
			queries.push(text);
			return (geo.postgres.query as (t: string, v?: unknown[]) => unknown)(text, values);
		}
	}
});

type Caller = 'member' | 'stranger';
mock.module('$lib/server/route-guards', {
	namedExports: {
		requireDirectoryAccess: async (_p: unknown, locals: { caller?: Caller }) => {
			if (!locals.caller) throw Object.assign(new Error(), { status: 401 });
			if (locals.caller === 'stranger') throw Object.assign(new Error(), { status: 403 });
			return { group: { id: 'g' }, user: {}, member: { id: 'm' } };
		}
	}
});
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

const { GET } = await import('./+server');
const { handle } = await import('../../../../hooks.server');

before(async () => {
	if (!pool) return;
	const { migrate } = await import('$lib/server/migrations');
	await migrate(pool);
	await geo.open();
});
after(async () => {
	await geo.close();
	await pool?.end();
});

async function ask(q: string, caller: Caller = 'member') {
	const res = await GET({
		params: { slug: 'example' },
		locals: { caller },
		url: new URL(`https://example.test/group/example/places?q=${encodeURIComponent(q)}`)
	} as never);
	return { res, body: (await res.json()) as { id: number; label: string }[] };
}

test('F7 R4: "par" lists Paris, France before Paris, Texas, at most ten, never cached', opts, () =>
	geo.run(async () => {
		const { res, body } = await ask('par');
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.ok(body.length <= 10);
		const ids = body.map((p) => p.id);
		assert.ok(ids.indexOf(2988507) >= 0 && ids.indexOf(2988507) < ids.indexOf(4717560));
		assert.deepEqual(Object.keys(body[0]).sort(), ['id', 'label']);
	})
);

test('F7 R4: "nyc" answers New York City first', opts, () =>
	geo.run(async () => {
		const { body } = await ask('nyc');
		assert.deepEqual(body[0], { id: 5128581, label: 'New York City, New York, United States' });
	})
);

test('F7 R4: "san francuisco" answers San Francisco', opts, () =>
	geo.run(async () => {
		const { body } = await ask('san francuisco');
		assert.ok(body.some((p) => p.label === 'San Francisco, California, United States'));
	})
);

test('F7 R4: one character answers an empty list without a query', async () => {
	queries.length = 0;
	const { res, body } = await ask('p');
	assert.deepEqual(body, []);
	assert.equal(res.headers.get('cache-control'), 'private, no-store');
	assert.deepEqual(queries, []);
});

test('F7 R4: a signed-in visitor who is no member is refused before any query', async () => {
	queries.length = 0;
	await assert.rejects(ask('paris', 'stranger'), (e) => (e as { status: number }).status === 403);
	assert.deepEqual(queries, []);
});

// What the hooks answer a guest, for a route id and the path it was reached on.
async function guest(routeId: string, path: string): Promise<{ status: number; location: string }> {
	const at = new URL(`https://example.test${path}`);
	try {
		const res = await handle({
			event: {
				url: at,
				request: new Request(at),
				route: { id: routeId },
				locals: {},
				cookies: { get: () => undefined, delete: () => {}, set: () => {} },
				getClientAddress: () => '127.0.0.1',
				setHeaders: () => {},
				isDataRequest: false
			} as never,
			resolve: async () => {
				throw new Error('a guest reached the route');
			}
		});
		return { status: res.status, location: res.headers.get('location') ?? '' };
	} catch (e) {
		if (isRedirect(e)) return { status: e.status, location: e.location };
		if (isHttpError(e)) return { status: e.status, location: '' };
		throw e;
	}
}

test('F7 R4: a signed-out request gets the refusal the member directory gives', async () => {
	const directory = await guest('/group/[slug]/members', '/group/example/members');
	const places = await guest('/group/[slug]/places', '/group/example/places');
	assert.equal(directory.status, 303);
	assert.deepEqual(places, {
		status: directory.status,
		location: directory.location.replace('members', 'places')
	});
	queries.length = 0;
	await assert.rejects(
		async () =>
			GET({
				params: { slug: 'example' },
				locals: {},
				url: new URL('https://example.test/x?q=paris')
			} as never),
		(e: unknown) => (e as { status: number }).status === 401
	);
	assert.deepEqual(queries, []);
});
