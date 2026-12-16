import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';

process.env.NODE_ENV = 'production';
process.env.ORIGIN = 'https://www.api-http.example';
process.env.SITE_GATE = 'off';
delete process.env.SESSION_COOKIE_NAME;
Object.assign(globalThis, {
  __SVELTEKIT_SERVER_TRACING_ENABLED__: false,
  __SVELTEKIT_PATHS_BASE__: '',
  __SVELTEKIT_PATHS_ASSETS__: '',
  __SVELTEKIT_APP_DIR__: '_app',
  __SVELTEKIT_PATHS_RELATIVE__: false
});
const kit = pathToFileURL(`${process.cwd()}/node_modules/@sveltejs/kit/src/`).href;
register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;',
    '__sveltekit/server': 'export const read_implementation = null; export const manifest = null;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    if (specifier === '$app/paths/internal/server') return { url: ${JSON.stringify(kit + 'runtime/app/paths/internal/server.js')}, shortCircuit: true };
    return next(specifier, context);
  }
`), import.meta.url);

mock.module('$lib/server/postgres', { namedExports: {
  pgPool: () => assert.fail('unexpected pool access'),
  query: async () => assert.fail('unauthenticated request reached Postgres'),
  withTransaction: async () => assert.fail('unauthenticated request mutated data')
} });
mock.module('$lib/server/rate-limit', { namedExports: {
  rateLimitKey: (bucket: string, id: string) => `${bucket}:${id}`,
  rateLimited: async () => assert.fail('unauthenticated request spent a token bucket'),
  hashId: (id: string) => id
} });
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('$lib/server/repo-access', { namedExports: {
  REPO_ACCESS: null, startRepoAccessSync: () => {}, requestRepoSync: () => {}
} });
mock.module('$lib/server/email', { namedExports: {
  sendMembershipApprovedEmail: async () => assert.fail('unauthenticated request sent mail')
} });
mock.module('$lib/server/session-store', { namedExports: {
  SESSION_COOKIE_NAME: '__Host-community_session',
  APEX_SESSION_COOKIE_NAME: 'community_session',
  RETIRED_COOKIE_NAMES: [],
  SESSION_COOKIE_OPTIONS: { path: '/' },
  APEX_COOKIE_OPTIONS: { path: '/', domain: '.api-http.example' },
  getSession: async () => assert.fail('request consulted a browser session'),
  deleteUserSessions: async () => assert.fail('request revoked a session')
} });

const { handle } = await import('../../hooks.server');
const approve = await import('../../routes/api/v1/groups/[slug]/requests/[id]/approve/+server');
const deny = await import('../../routes/api/v1/groups/[slug]/requests/[id]/deny/+server');
const { respond } = await import(kit + 'runtime/server/respond.js');
const { parse_route_id } = await import(kit + 'utils/routing.js');
const { load_config } = await import(kit + 'core/config/index.js');
const config = await load_config();

// Use the application's validated config, including SvelteKit's defaults.
const options = {
  csrf_check_origin: config.kit.csrf.checkOrigin && !config.kit.csrf.trustedOrigins.includes('*'),
  csrf_trusted_origins: config.kit.csrf.trustedOrigins,
  hooks: {
    handle, reroute: () => undefined, transport: {},
    handleFetch: ({ request, fetch }: { request: Request; fetch: typeof globalThis.fetch }) => fetch(request),
    handleError: ({ error }: { error: unknown }) => { throw error; }
  }
};
type Endpoint = { id: string; endpoint: () => Promise<{ POST: unknown }> };
const endpoints: Endpoint[] = [
  { id: '/api/v1/groups/[slug]/requests/[id]/approve', endpoint: async () => approve },
  { id: '/api/v1/groups/[slug]/requests/[id]/deny', endpoint: async () => deny },
  { id: '/group/[slug]/admin/requests', endpoint: async () => ({ POST: () => assert.fail('browser write escaped its origin check') }) }
];
const manifest = {
  appDir: '_app', appPath: '_app', assets: new Set(), mimeTypes: {},
  _: {
    routes: endpoints.map((entry) => ({ ...entry, ...parse_route_id(entry.id), page: null })),
    matchers: async () => ({}), nodes: [], remotes: {}
  }
};

async function post(path: string, contentType: string, origin: string | null = 'https://elsewhere.example') {
  return respond(new Request(new URL(path, process.env.ORIGIN), {
    method: 'POST',
    headers: {
      ...(origin === null ? {} : { origin }),
      cookie: '__Host-community_session=sid-admin',
      'content-type': contentType,
      accept: 'application/json'
    },
    body: ''
  }), options, manifest, { error: false, depth: 0, getClientAddress: () => '192.0.2.1' });
}

for (const action of ['approve', 'deny']) {
  const path = `/api/v1/groups/mine/requests/00000000-0000-4000-8000-000000000004/${action}`;
  for (const contentType of ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=review', 'text/plain']) {
    test(`session-only ${action} with ${contentType} gets the bearer 401 through the server`, async () => {
      const response = await post(path, contentType);
      const body = await response.text();
      assert.equal(response.status, 401, `${contentType}: ${body}`);
      assert.equal(response.headers.get('content-type'), 'application/json');
      assert.deepEqual(JSON.parse(body), { error: 'unauthorized' });
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    });
  }
}

for (const contentType of ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=review', 'text/plain']) {
  test(`browser write with ${contentType} keeps its cross-site refusal`, async () => {
    const response = await post('/group/mine/admin/requests', contentType);
    assert.equal(response.status, 403);
  });
}

for (const contentType of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=review', 'text/plain']) {
  test(`browser write with ${contentType} keeps its missing-origin refusal`, async () => {
    const response = await post('/group/mine/admin/requests', contentType, null);
    assert.equal(response.status, 403);
  });
}
