import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Handle } from '@sveltejs/kit';

delete process.env.SESSION_COOKIE_NAME;
delete process.env.SITE_GATE;
process.env.ORIGIN = 'https://www.b37.example';
process.env.PUBLIC_BASE_DOMAIN = 'b37.example';
process.env.LOREM_REDIS_PREFIX = 'b37-origin';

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

const kv = new Map<string, unknown>();
mock.module('$lib/server/redis', {
  namedExports: {
    redis: {
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, value: unknown) => { kv.set(key, value); return 'OK'; },
      del: async (...keys: string[]) => keys.reduce((n, key) => n + Number(kv.delete(key)), 0),
      sadd: async () => 1,
      expire: async () => 1,
      incr: async () => 1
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

// Each endpoint's first side effect, recorded instead of reaching Postgres.
const reached: string[] = [];
const group = { id: 'group-b37', slug: 'g' };
const member = { id: 'member-b37', email: 'victim@b37.example', identSubject: null };

const realGroups = await import('./groups');
mock.module('$lib/server/groups', {
  namedExports: { ...realGroups, getGroupBySlug: async () => group }
});
const realMembers = await import('./members');
mock.module('$lib/server/members', {
  namedExports: { ...realMembers, getMemberById: async () => member }
});
const realGuards = await import('./route-guards');
mock.module('$lib/server/route-guards', {
  namedExports: {
    ...realGuards,
    requireDirectoryAccess: async (_p: unknown, locals: App.Locals) => ({
      group, user: locals.user, member
    })
  }
});
const realStars = await import('./stars');
mock.module('$lib/server/stars', {
  namedExports: { ...realStars, addStar: async () => { reached.push('star'); } }
});
const realEmailChange = await import('./email-change');
mock.module('$lib/server/email-change', {
  namedExports: {
    ...realEmailChange,
    requestEmailChange: async () => { reached.push('email'); return { ok: true }; }
  }
});
const realPasskeyStore = await import('./passkey-store');
mock.module('$lib/server/passkey-store', {
  namedExports: {
    ...realPasskeyStore,
    authenticationOptions: async () => { reached.push('passkey'); return { challenge: 'c' }; }
  }
});
const realRateLimit = await import('./rate-limit');
mock.module('$lib/server/rate-limit', {
  namedExports: { ...realRateLimit, rateLimited: async () => false }
});

const { handle } = await import('../../hooks.server');
const { SESSION_COOKIE_NAME, createSession } = await import('./session-store');
const { get_cookies, add_cookies_to_headers } = await import(
  pathToFileURL('node_modules/@sveltejs/kit/src/runtime/server/cookie.js').href
);

const routes = {
  email: {
    id: '/group/[slug]/members/[id]/email',
    path: '/group/g/members/member-b37/email',
    params: { slug: 'g', id: 'member-b37' },
    body: { email: 'attacker@evil.example' },
    module: await import('../../routes/group/[slug]/members/[id]/email/+server')
  },
  star: {
    id: '/group/[slug]/members/[id]/star',
    path: '/group/g/members/member-b37/star',
    params: { slug: 'g', id: 'member-b37' },
    body: {},
    module: await import('../../routes/group/[slug]/members/[id]/star/+server')
  },
  passkey: {
    id: '/(auth)/auth/passkey',
    path: '/auth/passkey',
    params: {},
    body: { step: 'options' },
    module: await import('../../routes/(auth)/auth/passkey/+server')
  }
} as const;

const sessionId = await createSession({
  user: {
    id: member.id, subject: 'email:victim@b37.example',
    email: member.email, name: 'Victim', image: ''
  },
  accessToken: '', idToken: '', profile: {},
  expiresAt: Date.now() + 60_000,
  auth: { method: 'magic-link', at: Date.now() - 1_000 }
});

type Shape = { headers: Record<string, string>; body: 'json' | 'blob' };

async function post(name: keyof typeof routes, shape: Shape) {
  const route = routes[name];
  const url = new URL(route.path, 'https://www.b37.example');
  const payload = JSON.stringify(route.body);
  const request = new Request(url, {
    method: 'POST',
    headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionId}`, ...shape.headers },
    body: shape.body === 'json' ? payload : new Blob([payload])
  });
  const jar = get_cookies(request, url);
  jar.set_trailing_slash('never');
  const event = {
    url, request, route: { id: route.id }, params: route.params,
    locals: {} as App.Locals, cookies: jar.cookies,
    getClientAddress: () => '192.0.2.1'
  };
  reached.length = 0;
  const response = await handle({
    event: event as never,
    resolve: async (e) => {
      const response = await route.module.POST(e as never);
      add_cookies_to_headers(response.headers, jar.new_cookies.values());
      return response;
    }
  });
  return { status: response.status, reached: [...reached] };
}

const json = { 'content-type': 'application/json' };
const cases: { label: string; shape: Shape; refused: boolean }[] = [
  {
    label: 'a JSON POST from a foreign origin is refused',
    shape: { headers: { ...json, origin: 'https://dev.b37.example' }, body: 'json' },
    refused: true
  },
  {
    label: 'a Blob POST with no content type from a foreign origin is refused',
    shape: { headers: { origin: 'https://dev.b37.example' }, body: 'blob' },
    refused: true
  },
  {
    label: 'a same-origin JSON POST reaches the handler',
    shape: { headers: { ...json, origin: 'https://www.b37.example' }, body: 'json' },
    refused: false
  },
  {
    label: 'a Sec-Fetch-Site: same-site POST with no Origin is refused',
    shape: { headers: { ...json, 'sec-fetch-site': 'same-site' }, body: 'json' },
    refused: true
  },
  {
    label: 'a POST with neither header reaches the handler',
    shape: { headers: json, body: 'json' },
    refused: false
  }
];

for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
  for (const c of cases) {
    test(`B37 R4 ${name}: ${c.label}`, async () => {
      const { status, reached } = await post(name, c.shape);
      if (c.refused) {
        assert.equal(status, 403);
        assert.deepEqual(reached, [], `the ${name} handler ran for a cross-site request`);
      } else {
        assert.equal(status, 200);
        assert.deepEqual(reached, [name]);
      }
    });
  }
}

test('B37 R2: a forged Host cannot make a foreign Origin match', async () => {
  const url = new URL('/auth/passkey', 'https://dev.b37.example');
  const request = new Request(url, {
    method: 'POST',
    headers: { ...json, host: 'dev.b37.example', origin: 'https://dev.b37.example' },
    body: JSON.stringify({ step: 'options' })
  });
  const jar = get_cookies(request, url);
  reached.length = 0;
  const response = await handle({
    event: {
      url, request, route: { id: routes.passkey.id }, params: {},
      locals: {} as App.Locals, cookies: jar.cookies, getClientAddress: () => '192.0.2.1'
    } as never,
    resolve: (e) => routes.passkey.module.POST(e as never)
  });
  assert.equal(response.status, 403);
  assert.deepEqual(reached, []);
});

test('B37 R3: a refused request never resolves the session and logs one line', async () => {
  const lines: string[] = [];
  const original = console.error;
  const gets: string[] = [];
  const redisModule = await import('./redis');
  const realGet = redisModule.redis.get;
  (redisModule.redis as { get: typeof realGet }).get = (async (key: string) => {
    gets.push(key);
    return realGet(key);
  }) as typeof realGet;
  console.error = (line: string) => { lines.push(line); };
  try {
    const { status } = await post('email', {
      headers: { ...json, origin: 'https://dev.b37.example', 'sec-fetch-site': 'same-site' },
      body: 'json'
    });
    assert.equal(status, 403);
  } finally {
    console.error = original;
    (redisModule.redis as { get: typeof realGet }).get = realGet;
  }
  assert.deepEqual(gets, [], 'the session was loaded for a refused request');
  const refused = lines.map((l) => JSON.parse(l)).filter((e) => e.msg === 'security.origin-refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].path, routes.email.path);
  assert.equal(refused[0].origin, 'https://dev.b37.example');
  assert.equal(refused[0].secFetchSite, 'same-site');
});

// SvelteKit's own form origin check is off (svelte.config.js), because it runs
// before any hook and answered the bearer API in a form that API may not use.
// Every refusal it made on a browser route is the hook's to make instead.
test('the framework check is off only in favor of the hook', async () => {
  const config = (await import('../../../svelte.config.js')).default as {
    kit: { csrf?: { checkOrigin?: boolean; trustedOrigins?: string[] } };
  };
  assert.deepEqual(config.kit.csrf?.trustedOrigins, ['*']);
});

for (const type of [
  'application/x-www-form-urlencoded',
  'multipart/form-data; boundary=b37',
  'TEXT/PLAIN;charset=utf-8',
  'application/x-sveltekit-formdata'
]) {
  for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
    for (const [label, origin] of [
      ['a foreign Origin', { origin: 'https://dev.b37.example' }],
      ['Origin: null', { origin: 'null' }],
      ['no Origin', {}]
    ] as const) {
      test(`${name}: a ${type} POST with ${label} is refused by the hook`, async () => {
        const { status, reached } = await post(name, {
          headers: { 'content-type': type, ...origin },
          body: 'json'
        });
        assert.equal(status, 403);
        assert.deepEqual(reached, []);
      });
    }
  }
}

for (const configured of [
  'https://www.b37.example:443',
  'https://WWW.B37.EXAMPLE'
]) {
  for (const endpoint of ['email', 'star', 'passkey'] as const) {
    test(`review R2: ${endpoint} accepts the adapter origin for ORIGIN=${configured}`, async () => {
      const saved = process.env.ORIGIN;
      process.env.ORIGIN = configured;
      try {
        const { status, reached } = await post(endpoint, {
          headers: { ...json, origin: new URL(configured).origin },
          body: 'json'
        });
        assert.equal(status, 200, 'the adapter and hook must agree on the configured origin');
        assert.deepEqual(reached, [endpoint]);
      } finally {
        process.env.ORIGIN = saved;
      }
    });
  }
}

test('review B36: a refused JSON POST still expires presented apex cookies', async () => {
  const url = new URL('https://www.b37.example/healthz');
  const request = new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://dev.b37.example',
      cookie: 'community_session=old; community_gate=old'
    },
    body: '{}'
  });
  const jar = get_cookies(request, url);
  jar.set_trailing_slash('never');
  const response = await handle({
    event: {
      url, request, route: { id: '/healthz' }, locals: {}, cookies: jar.cookies
    } as never,
    resolve: async () => {
      const response = new Response('handler');
      add_cookies_to_headers(response.headers, jar.new_cookies.values());
      return response;
    }
  });
  const cookies = response.headers.getSetCookie();
  for (const name of ['community_session', 'community_gate']) {
    assert.ok(cookies.some((line) =>
      line.startsWith(`${name}=;`) &&
      line.includes('Domain=.b37.example') && line.includes('Path=/') &&
      line.includes('Max-Age=0')
    ), `${name} expiry missing from the first response: ${JSON.stringify(cookies)}`);
  }
});

test('R2: an ORIGIN adapter-node would refuse matches no request origin', async () => {
  const saved = process.env.ORIGIN;
  process.env.ORIGIN = 'ftp://www.b37.example';
  try {
    const { status, reached } = await post('star', {
      headers: { ...json, origin: 'ftp://www.b37.example' },
      body: 'json'
    });
    assert.equal(status, 403);
    assert.deepEqual(reached, []);
  } finally {
    process.env.ORIGIN = saved;
  }
});
