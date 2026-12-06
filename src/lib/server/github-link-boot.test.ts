import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';

// A skin with `github_link` and an environment missing the OAuth client: the
// server module refuses to load, naming the variable, the way hooks.server.ts
// refuses a mail transport missing its domain. Each case imports the hooks
// under its own URL, since a module that threw at load stays thrown.

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {} } };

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

mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
const refused: unknown[] = [];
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
	import(`${pathToFileURL(resolve('src/hooks.server.ts')).href}?boot=${n}`);
const { assertGithubLinkConfig, githubOAuthClient } = await import(
	pathToFileURL(resolve('src/lib/server/github-link.ts')).href
);

const ID = 'GITHUB_OAUTH_CLIENT_ID';
const SECRET = 'GITHUB_OAUTH_CLIENT_SECRET';

test('R1: with github_link set and no OAuth client the app refuses to start, naming both variables', async () => {
	delete process.env[ID];
	delete process.env[SECRET];
	await assert.rejects(
		hooks(1),
		(e: Error) => e.message.includes(ID) && e.message.includes(SECRET)
	);
	assert.ok(
		refused.some((r) => (r as { event: string }).event === 'boot.github-link-refused'),
		'the refusal was not logged'
	);
});

test('R1: with either variable unset or blank the app refuses to start, naming that one', async () => {
	process.env[ID] = 'Iv1.client';
	process.env[SECRET] = '   ';
	await assert.rejects(
		hooks(2),
		(e: Error) => e.message.includes(SECRET) && !e.message.includes(ID)
	);
	delete process.env[ID];
	process.env[SECRET] = 'secret';
	await assert.rejects(
		hooks(3),
		(e: Error) => e.message.includes(ID) && !e.message.includes(SECRET)
	);
});

test('R1: with both variables set the app starts', async () => {
	process.env[ID] = 'Iv1.client';
	process.env[SECRET] = 'secret';
	const { handle } = await hooks(4);
	assert.equal(typeof handle, 'function');
});

test('R1: the check binds only where the skin turns the feature on', () => {
	assert.doesNotThrow(() => assertGithubLinkConfig(false, {}));
	assert.throws(() => assertGithubLinkConfig(true, {}), new RegExp(ID));
	assert.deepEqual(githubOAuthClient({ [ID]: ' a ', [SECRET]: ' b ' }), {
		clientId: 'a',
		clientSecret: 'b'
	});
});

test('F1 review R1: per-member callbacks document the required wildcard setting', () => {
  const section = readFileSync('docs/features.md', 'utf8').split('## GitHub linking')[1].split('\n## ')[0];
  assert.match(section, /wildcard matching/i,
    'registering only the origin does not authorize descendant callbacks unless wildcard matching is enabled');
});
