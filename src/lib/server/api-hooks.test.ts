// The bearer API through the whole hook chain (src/hooks.server.ts), every
// endpoint against every credential, once with the site gate off and once,
// in a child process, with SITE_GATE=password. The handler-level suites call
// the route modules directly and so cannot see a hook that answers first.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GATED = process.env.API_HOOKS_GATE === 'password';
process.env.ORIGIN = 'https://www.api-hooks.example';
process.env.SITE_GATE = GATED ? 'password' : 'off';
process.env.SITE_GATE_PASSWORD = 'api-hooks-password';
delete process.env.SESSION_COOKIE_NAME;

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }
`),
	import.meta.url
);

const GROUP_ROW = {
	id: '10000000-0000-4000-8000-000000000001',
	slug: 'mine',
	name: 'Mine',
	status: 'active',
	landing_md: null,
	showcase_enabled: false,
	showcase_max: null,
	showcase_random: false
};
const OTHER_ROW = { ...GROUP_ROW, id: '10000000-0000-4000-8000-000000000002', slug: 'theirs' };
const SECRET = Buffer.alloc(32, 9).toString('base64url');
const REQUEST_ID = '10000000-0000-4000-8000-000000000009';
const MEMBER_ID = '10000000-0000-4000-8000-000000000008';

type TokenRow = { id: string; group_id: string; scopes: string[]; revoked_at: Date | null };
const TOKENS: Record<'read' | 'write' | 'revoked' | 'other', TokenRow> = {
	read: {
		id: '10000000-0000-4000-8000-000000000003',
		group_id: GROUP_ROW.id,
		scopes: ['read'],
		revoked_at: null
	},
	write: {
		id: '10000000-0000-4000-8000-000000000004',
		group_id: GROUP_ROW.id,
		scopes: ['read', 'write'],
		revoked_at: null
	},
	revoked: {
		id: '10000000-0000-4000-8000-000000000005',
		group_id: GROUP_ROW.id,
		scopes: ['read', 'write'],
		revoked_at: new Date()
	},
	other: {
		id: '10000000-0000-4000-8000-000000000006',
		group_id: OTHER_ROW.id,
		scopes: ['read', 'write'],
		revoked_at: null
	}
};

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => assert.fail('unexpected pool access'),
		withTransaction: async () => assert.fail('unexpected transaction'),
		query: async (sql: string, values: unknown[] = []) => {
			if (/FROM api_token WHERE id/.test(sql)) {
				const t = Object.values(TOKENS).find((r) => r.id === values[0]);
				return {
					rows: t
						? [{ ...t, name: 'script', secret_hash: createHash('sha256').update(SECRET).digest() }]
						: []
				};
			}
			if (/FROM "group" WHERE (slug|id)/.test(sql)) {
				const key = /WHERE id/.test(sql) ? 'id' : 'slug';
				return { rows: [GROUP_ROW, OTHER_ROW].filter((g) => g[key] === values[0]) };
			}
			if (/UPDATE api_token SET last_used_at/.test(sql)) return { rows: [] };
			assert.fail(`unexpected query: ${sql}`);
		}
	}
});
mock.module('$lib/server/rate-limit', {
	namedExports: {
		rateLimitKey: (bucket: string, id: string) => `${bucket}:${id}`,
		rateLimited: async () => false,
		hashId: (id: string) => id
	}
});
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('$lib/server/repo-access', {
	namedExports: { REPO_ACCESS: null, startRepoAccessSync: () => {}, requestRepoSync: () => {} }
});
const user = {
	id: 'admin',
	subject: 'email:admin@example.org',
	email: 'admin@example.org',
	name: 'Admin',
	image: ''
};
let sessionReads = 0;
mock.module('$lib/server/session-store', {
	namedExports: {
		SESSION_COOKIE_NAME: '__Host-community_session',
		APEX_SESSION_COOKIE_NAME: 'community_session',
		RETIRED_COOKIE_NAMES: [],
		SESSION_COOKIE_OPTIONS: { path: '/' },
		APEX_COOKIE_OPTIONS: { path: '/', domain: '.api-hooks.example' },
		getSession: async () => {
			sessionReads++;
			return { user, expiresAt: Date.now() + 60000 };
		},
		deleteUserSessions: async () => 0
	}
});

// What each handler reaches once authenticated, recorded instead of run: the
// handler-level suites own what those functions do.
const reached: string[] = [];
const realRequests = await import('./requests');
mock.module('$lib/server/requests', {
	namedExports: {
		...realRequests,
		listRequests: async () => (reached.push('list-requests'), []),
		approveAndNotify: async () => (
			reached.push('approve'),
			{ email: 'a@example.org', memberId: MEMBER_ID }
		),
		denyAndRevoke: async () => (reached.push('deny'), { email: 'a@example.org' }),
		requestExists: async () => true
	}
});
const realMembers = await import('./members');
mock.module('$lib/server/members', {
	namedExports: {
		...realMembers,
		listMembers: async () => (reached.push('list-members'), []),
		getMemberById: async () => (
			reached.push('get-member'),
			{ id: MEMBER_ID, username: null, name: 'M', city: null, email: null }
		)
	}
});
const realAvatars = await import('./avatars');
mock.module('$lib/server/avatars', {
	namedExports: { ...realAvatars, avatarIdsByEmailMd5: async () => new Map() }
});

const { handle } = await import('../../hooks.server');
const { with_request_store } = await import(
	pathToFileURL(`${process.cwd()}/node_modules/@sveltejs/kit/src/exports/internal/server.js`).href
);
const routes = {
	members: await import('../../routes/api/v1/groups/[slug]/members/+server'),
	member: await import('../../routes/api/v1/groups/[slug]/members/[id]/+server'),
	requests: await import('../../routes/api/v1/groups/[slug]/requests/+server'),
	approve: await import('../../routes/api/v1/groups/[slug]/requests/[id]/approve/+server'),
	deny: await import('../../routes/api/v1/groups/[slug]/requests/[id]/deny/+server')
};

type Endpoint = {
	key: string;
	routeId: string;
	path: string;
	write: boolean;
	run: (e: never) => Response | Promise<Response>;
};
const ENDPOINTS: Endpoint[] = [
	{
		key: 'list-members',
		routeId: 'members',
		path: 'members',
		write: false,
		run: routes.members.GET
	},
	{
		key: 'get-member',
		routeId: 'members/[id]',
		path: `members/${MEMBER_ID}`,
		write: false,
		run: routes.member.GET
	},
	{
		key: 'list-requests',
		routeId: 'requests',
		path: 'requests',
		write: false,
		run: routes.requests.GET
	},
	{
		key: 'approve',
		routeId: 'requests/[id]/approve',
		path: `requests/${REQUEST_ID}/approve`,
		write: true,
		run: routes.approve.POST
	},
	{
		key: 'deny',
		routeId: 'requests/[id]/deny',
		path: `requests/${REQUEST_ID}/deny`,
		write: true,
		run: routes.deny.POST
	}
];

type Cred = 'read' | 'write' | 'revoked' | 'other' | 'none' | 'session' | 'session-cross-site';

function through(
	routeId: string,
	pathname: string,
	method: string,
	headers: Record<string, string>,
	resolve: (e: never) => Response | Promise<Response>,
	params: Record<string, string>
): Promise<Response> {
	const url = new URL(pathname, process.env.ORIGIN);
	const cookie = headers.cookie ?? '';
	const event = {
		url,
		request: new Request(url, { method, headers, ...(method === 'POST' ? { body: '' } : {}) }),
		params,
		route: { id: routeId },
		locals: {},
		cookies: {
			get: (name: string) =>
				new RegExp(`(?:^|; )${name.replace(/[^\w-]/g, '\\$&')}=([^;]*)`).exec(cookie)?.[1],
			delete: () => {}
		},
		getClientAddress: () => '192.0.2.1'
	};
	const state = {
		tracing: { record_span: ({ fn }: { fn: (current: object) => unknown }) => fn({}) }
	};
	return with_request_store({ event, state }, () =>
		handle({ event: event as never, resolve: resolve as never })
	);
}

function call(ep: Endpoint, cred: Cred): Promise<Response> {
	const headers: Record<string, string> = {};
	const tok = TOKENS[cred as keyof typeof TOKENS];
	if (tok) headers.authorization = `Bearer cc_${tok.id}_${SECRET}`;
	if (cred === 'session' || cred === 'session-cross-site') {
		headers.cookie = '__Host-community_session=sid-admin';
	}
	if (ep.write) {
		headers.origin =
			cred === 'session-cross-site' ? 'https://elsewhere.example' : process.env.ORIGIN!;
		headers['sec-fetch-site'] = cred === 'session-cross-site' ? 'cross-site' : 'same-origin';
	}
	return through(
		`/api/v1/groups/[slug]/${ep.routeId}`,
		`/api/v1/groups/${GROUP_ROW.slug}/${ep.path}`,
		ep.write ? 'POST' : 'GET',
		headers,
		ep.run,
		{ slug: GROUP_ROW.slug, id: ep.write ? REQUEST_ID : MEMBER_ID }
	);
}

const CREDS: Cred[] = [
	'read',
	'write',
	'revoked',
	'other',
	'none',
	'session',
	'session-cross-site'
];

function expected(ep: Endpoint, cred: Cred): { status: number; error?: string } {
	if (cred === 'write') return { status: 200 };
	if (cred === 'read')
		return ep.write ? { status: 403, error: 'insufficient_scope' } : { status: 200 };
	return { status: 401, error: 'unauthorized' };
}

test(`${GATED ? 'gate on' : 'gate off'}: each API endpoint answers each credential through the hooks`, async () => {
	for (const ep of ENDPOINTS) {
		for (const cred of CREDS) {
			if (!ep.write && cred === 'session-cross-site') continue;
			reached.length = 0;
			const label = `${ep.key} with ${cred}`;
			const res = await call(ep, cred);
			const want = expected(ep, cred);
			assert.equal(res.status, want.status, label);
			assert.equal(res.headers.get('content-type'), 'application/json', label);
			assert.equal(res.headers.get('x-content-type-options'), 'nosniff', label);
			const body = await res.json();
			if (want.error) assert.deepEqual(body, { error: want.error }, label);
			assert.deepEqual(reached, want.status === 200 ? [ep.key] : [], label);
		}
	}
});

test(`${GATED ? 'gate on' : 'gate off'}: a session cookie is never read on an API route`, async () => {
	sessionReads = 0;
	for (const ep of ENDPOINTS) await call(ep, 'session');
	assert.equal(sessionReads, 0);
});

// The skip covers the API's resolved route and nothing else: a browser route
// keeps its cross-site refusal and, when gated, the gate page.
test(`${GATED ? 'gate on' : 'gate off'}: browser routes keep the origin check and the site gate`, async () => {
	const unreached = () => assert.fail('a browser route was resolved past its controls');
	const post = await through(
		'/group/[slug]/members/[id]',
		'/members/someone',
		'POST',
		{
			cookie: '__Host-community_session=sid-admin',
			origin: 'https://elsewhere.example',
			'content-type': 'application/json'
		},
		unreached,
		{ slug: GROUP_ROW.slug, id: 'someone' }
	);
	assert.equal(post.status, 403);
	assert.equal(await post.text(), 'Cross-site request refused');

	if (GATED) {
		const page = await through('/group/[slug]/members', '/members', 'GET', {}, unreached, {
			slug: GROUP_ROW.slug
		});
		assert.equal(page.status, 200);
		assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
		// An unmatched path under /api/ resolves no bearer handler, so it gets no skip.
		const stray = await through(
			null as never,
			'/api/v1/groups/mine/nope',
			'GET',
			{},
			unreached,
			{}
		);
		assert.equal(stray.headers.get('content-type'), 'text/html; charset=utf-8');
	}
});

if (!GATED) {
	test('the same cases hold with the site gate on', () => {
		const env: NodeJS.ProcessEnv = { ...process.env, API_HOOKS_GATE: 'password' };
		delete env.NODE_TEST_CONTEXT;
		const result = spawnSync(
			process.execPath,
			[
				'--import',
				'tsx',
				'--import',
				'./src/lib/skin/register-node.ts',
				'--experimental-test-module-mocks',
				'--test',
				fileURLToPath(import.meta.url)
			],
			{ env, encoding: 'utf8', timeout: 60000 }
		);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /# pass 3\b/);
	});
}
