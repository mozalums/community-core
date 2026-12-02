import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, mock, test } from 'node:test';
import { launchChromium } from '../../../scripts/chromium.ts';

process.env.SESSION_COOKIE_NAME = '__Host-Http-b36_review';
process.env.BASE_URL = 'http://www.f08.localhost:5899';
process.env.PUBLIC_BASE_DOMAIN = 'f08.localhost';
delete process.env.SITE_GATE;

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
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
};

const browser = await launchChromium();
after(async () => { await browser.close(); });
const seedContext = await browser.newContext();
let seeded: BrowserSeed[] = [];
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
  namedExports: { createClient: () => ({ connect: async () => {}, set: async () => {} }) }
});
mock.module('$lib/server/redis', { namedExports: { redis: {} } });
mock.module('../../../scripts/chromium.ts', {
  namedExports: {
    launchChromium: async () => ({
      newContext: async () => ({
        newPage: async () => ({ goto: async () => { throw stop; } }),
        newCDPSession: async () => ({ send: async () => {} }),
        route: async () => {},
        addCookies: async (cookies: BrowserSeed[]) => {
          seeded = cookies;
          await seedContext.addCookies(cookies);
        }
      })
    })
  }
});

const { SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS, parseSessionCookieName } =
  await import('./session-store');
let scriptError: unknown;
try {
  await import('../../../scripts/f08-passkey-e2e.mts');
} catch (error) {
  scriptError = error;
}

test('B36 review: the configured name works with the production runtime cookie attributes', async () => {
  assert.equal(parseSessionCookieName(process.env, false), '__Host-Http-b36_review');
  const context = await browser.newContext();
  try {
    await context.addCookies([{
      name: SESSION_COOKIE_NAME,
      value: 'control',
      domain: new URL(process.env.BASE_URL!).hostname,
      ...SESSION_COOKIE_OPTIONS,
      sameSite: 'Lax'
    }]);
    const cookies = await context.cookies();
    assert.equal(cookies.length, 1);
    assert.equal(cookies[0].name, SESSION_COOKIE_NAME);
    assert.equal(cookies[0].httpOnly, true);
  } finally {
    await context.close();
  }
});

test('B36 review: the browser script can seed that accepted cookie-name override', async () => {
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].name, SESSION_COOKIE_NAME);
  assert.equal(scriptError, stop,
    `script failed before its first navigation: ${String(scriptError)}`);
  const cookies = await seedContext.cookies();
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].name, SESSION_COOKIE_NAME);
  assert.equal(cookies[0].httpOnly, true);
});
