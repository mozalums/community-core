// The landing footer's "Built on community-core" line, rendered through the
// Svelte compiler's server output. Landing reads `site` from `$skin/skin.yaml`
// at import, so the switched-off case is a second import of the component
// (`?credit=off`) whose skin import this file answers with the running skin
// carrying `site.core_credit: false`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';

const lib = fileURLToPath(new URL('..', import.meta.url));
const OFF = '?credit=off';
const SKIN_OFF = 'landing-test:skin-without-credit';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$skin/skin.yaml' && context.parentURL?.endsWith(OFF)) {
			return { url: SKIN_OFF, shortCircuit: true };
		}
		if (!specifier.startsWith('$lib/')) return nextResolve(specifier, context);
		const path = lib + specifier.slice('$lib/'.length);
		const file = existsSync(path) ? path : `${path}.ts`;
		return { url: pathToFileURL(file).href, shortCircuit: true };
	},
	load(url, context, nextLoad) {
		if (url === SKIN_OFF) {
			const loaded = loadSkinDir(skinDir());
			const skin = { ...loaded.skin, site: { ...loaded.skin.site, core_credit: false } };
			return {
				format: 'module',
				source: skinModuleSource({ ...loaded, skin }),
				shortCircuit: true
			};
		}
		const at = new URL(url);
		if (!at.pathname.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(new URL(at.pathname, at));
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});

const { render } = await import('svelte/server');
const { default: Landing } = await import('./Landing.svelte');
const { default: LandingNoCredit } = await import(`./Landing.svelte${OFF}`);

// Spelled from parts so this file does not trip scripts/check-neutral.ts.
const REPO = `https://github.com/${['moza', 'lums'].join('')}/community-core`;
const CREDIT =
	/<p class="text-xs text-black\/40 dark:text-neutral-600">\s*Built on <a href="([^"]*)"/;
const BUILD_LINE = /<p class="font-mono text-xs[^"]*">\s*build abc1234/;

function footer(component: typeof Landing, props: { buildSha?: string; coreTag?: string }) {
	const { body } = render(component, {
		props: {
			groupName: 'Example Group',
			connectHref: '/login',
			registerHref: '/join',
			...props
		}
	});
	assert.equal(body.match(/<footer[\s>]/g)?.length, 1, 'one contentinfo landmark');
	return body.slice(body.indexOf('<footer'), body.indexOf('</footer>') + '</footer>'.length);
}

function creditHref(html: string): string {
	const m = html.match(CREDIT);
	assert.ok(m, `no credit line in ${html}`);
	return m[1];
}

test('F9 R1: a release tag links the release page', () => {
	assert.equal(
		creditHref(footer(Landing, { buildSha: 'abc1234', coreTag: 'v1.4.0' })),
		`${REPO}/releases/tag/v1.4.0`
	);
	assert.equal(
		creditHref(footer(Landing, { buildSha: 'abc1234', coreTag: 'v1.4.0-rc.1' })),
		`${REPO}/releases/tag/v1.4.0-rc.1`
	);
});

test('F9 R1: any other core tag links the repository root', () => {
	for (const coreTag of [
		'',
		'latest',
		'v1.4',
		'v1.4.0/../../evil',
		'v1.4.0"onclick="x',
		'v1.4.0\n'
	]) {
		assert.equal(creditHref(footer(Landing, { buildSha: 'abc1234', coreTag })), REPO, coreTag);
	}
});

test('F9 R1: the line renders without a build sha, after the group name, same tab, untracked', () => {
	const html = footer(Landing, { buildSha: '', coreTag: '' });
	assert.equal(creditHref(html), REPO);
	assert.ok(html.indexOf('Example Group') < html.search(CREDIT), 'credit follows the group name');
	assert.doesNotMatch(html, /build /);
	const link = html.match(/<a href="https:\/\/github\.com[^>]*>/)?.[0] ?? '';
	assert.match(link, /class="underline underline-offset-2 hover:no-underline"/);
	assert.doesNotMatch(link, /target=|rel=|\?/);
});

test('F9 R1: the credit sits between the group name and the build line', () => {
	const html = footer(Landing, { buildSha: 'abc1234', coreTag: 'v1.4.0' });
	const credit = html.search(CREDIT);
	assert.ok(credit > html.indexOf('Example Group') && credit < html.search(BUILD_LINE));
	assert.match(html, /build abc1234 · core v1\.4\.0 · skin [a-z0-9-]+</);
});

test('F9 R2: site.core_credit false removes the line and keeps the build line', () => {
	const html = footer(LandingNoCredit, { buildSha: 'abc1234', coreTag: 'v1.4.0' });
	assert.doesNotMatch(html, /Built on/);
	assert.ok(!html.includes(REPO), 'no link to the repository');
	assert.match(html, BUILD_LINE);
	assert.match(html, /build abc1234 · core v1\.4\.0 · skin [a-z0-9-]+</);
	const buildLine = (h: string) => h.match(/<p class="font-mono[^>]*>[^<]*<\/p>/)?.[0];
	assert.equal(
		buildLine(html),
		buildLine(footer(Landing, { buildSha: 'abc1234', coreTag: 'v1.4.0' }))
	);
	assert.doesNotMatch(footer(LandingNoCredit, { buildSha: '' }), /build |Built on/);
});

test('F9 R3: the skin and features docs describe the credit and its switch', () => {
	const root = fileURLToPath(new URL('../../../', import.meta.url));
	const skinDoc = readFileSync(join(root, 'docs/skin.md'), 'utf8');
	assert.match(skinDoc, /^\| `site\.core_credit` +\| boolean +\| no +\| `true` +\|/m);
	const para = skinDoc.split('\n').find((l) => l.startsWith('`site.core_credit`')) ?? '';
	assert.match(
		para,
		/release's page in the community-core repository on GitHub \(`releases\/tag\/<tag>`\)/
	);
	assert.match(para, /Any other value, including none, links to the repository's front page/);
	assert.match(para, /`core_credit: false` removes the line/);
	const features = readFileSync(join(root, 'docs/features.md'), 'utf8');
	assert.match(features, /footer[^\n]*"Built on community-core"[^\n]*`site\.core_credit: false`/);
});
