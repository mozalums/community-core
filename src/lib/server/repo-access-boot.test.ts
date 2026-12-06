import assert from 'node:assert/strict';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';
import { testAppKey } from './github-fake';

// A skin with `repo_access`: hooks.server.ts refuses to load without the
// GitHub App, naming the variable, then starts the hourly sync once it has
// one. The schema's own refusals are in src/lib/skin/skin.test.ts. Each boot imports the hooks under its own
// URL, since a module that threw at load stays thrown.

const loaded = loadSkinDir(skinDir());
const block = { repo: 'example/skin' };
const on = { ...loaded, skin: { ...loaded.skin, github_link: {}, repo_access: block } };

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$skin/skin.yaml?raw': 'export default ' + ${JSON.stringify(JSON.stringify(loaded.text))} + ';',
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
  }`)
);

const started: unknown[] = [];
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
mock.module('$lib/server/repo-access', {
	namedExports: { startRepoAccessSync: (e: unknown) => started.push(e) }
});
const refused: { event: string; ctx: unknown }[] = [];
mock.module('$lib/server/log', {
	namedExports: {
		log: {
			debug() {},
			info() {},
			warn() {},
			error: (event: string, ctx: unknown) => refused.push({ event, ctx })
		}
	}
});

const hooks = (n: number) =>
	import(`${pathToFileURL(resolve('src/hooks.server.ts')).href}?repo-boot=${n}`);

const ID = 'GITHUB_APP_ID';
const KEY = 'GITHUB_APP_PRIVATE_KEY_B64';
process.env.GITHUB_OAUTH_CLIENT_ID = 'Iv1.client';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'secret';

test('R1: repo_access without the GitHub App refuses to start, naming both variables', async () => {
	delete process.env[ID];
	delete process.env[KEY];
	await assert.rejects(hooks(1), (e: Error) => e.message.includes(ID) && e.message.includes(KEY));
	assert.ok(refused.some((r) => r.event === 'boot.repo-access-refused'));
	assert.deepEqual(started, []);
});

test('R1: either variable missing, or a key that is not a PEM, refuses to start naming it', async () => {
	process.env[ID] = '4242';
	await assert.rejects(
		hooks(2),
		(e: Error) => e.message.includes(KEY) && !e.message.includes(`${ID} and`)
	);
	process.env[KEY] = Buffer.from('not a key').toString('base64');
	await assert.rejects(hooks(3), (e: Error) => /does not decode to a PEM/.test(e.message));
	delete process.env[KEY];
	assert.deepEqual(started, []);
});

test('R1 R5: with the App configured the app starts and starts the hourly sync with its env', async () => {
	process.env[ID] = '4242';
	process.env[KEY] = testAppKey().b64;
	await hooks(4);
	assert.equal(started.length, 1);
	assert.equal((started[0] as Record<string, string>)[ID], '4242');
	const text = JSON.stringify(refused);
	assert.ok(!text.includes(process.env[KEY]!.slice(0, 40)), 'the key reached a log line');
});
