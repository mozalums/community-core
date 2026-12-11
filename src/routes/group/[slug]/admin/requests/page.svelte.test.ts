// Server-renders the membership requests page to check where each card puts
// its copy buttons. `$app/forms` exists only inside SvelteKit, so a stand-in
// replaces it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';

const lib = fileURLToPath(new URL('../../../../../lib/', import.meta.url));
const STUBS: Record<string, string> = {
	'$app/forms': 'export const enhance = () => ({ destroy() {} });'
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier in STUBS) return { url: `virtual:${specifier}`, shortCircuit: true };
		if (!specifier.startsWith('$lib/')) return nextResolve(specifier, context);
		const path = lib + specifier.slice('$lib/'.length);
		const file = existsSync(path) ? path : `${path}.ts`;
		return { url: pathToFileURL(file).href, shortCircuit: true };
	},
	load(url, context, nextLoad) {
		if (url.startsWith('virtual:')) {
			return { format: 'module', source: STUBS[url.slice('virtual:'.length)], shortCircuit: true };
		}
		if (!url.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});

const { render } = await import('svelte/server');
const { default: Page } = await import('./+page.svelte');

type Req = { id: string; name: string; email: string };

function page(...requests: Req[]) {
	const data = {
		group: { slug: 'example', name: 'Example' },
		loadError: null,
		requests: requests.map((r) => ({ ...r, priorDenials: [], details: [] }))
	};
	return render(Page, { props: { data, form: null } as never }).body;
}

const cards = (html: string) => [...html.matchAll(/<li[\s\S]*?<\/li>/g)].map((m) => m[0]);
const copyLabels = (html: string) =>
	[...html.matchAll(/<button type="button" aria-label="(Copy [^"]*)"/g)].map((m) => m[1]);
const withoutForms = (html: string) => html.replace(/<form[\s\S]*?<\/form>/g, '');

const ADA = {
	id: '00000000-0000-4000-8000-000000000001',
	name: 'Ada Byron',
	email: 'ada@example.org'
};
const ANON = { id: '00000000-0000-4000-8000-000000000002', name: '', email: 'anon@example.org' };

test('F6 R4: a card with a name offers both copies; one without offers only the email', () => {
	const [named, unnamed] = cards(page(ADA, ANON));
	assert.deepEqual(copyLabels(named), ['Copy name', 'Copy email']);
	assert.deepEqual(copyLabels(unnamed), ['Copy email']);
	assert.match(
		unnamed,
		/<p class="font-medium">\s*anon@example.org/,
		'heading lost the email fallback'
	);
});

test('F6 R4: a request with no name and no email shows the placeholder and no copy button', () => {
	const [card] = cards(page({ ...ANON, email: '' }));
	assert.match(card, /Unnamed request/);
	assert.deepEqual(copyLabels(card), []);
});

test('F6 R5: neither copy button sits inside a form, and they come before the actions in reading order', () => {
	const [card] = cards(page(ADA));
	const forms = [...card.matchAll(/<form[\s\S]*?<\/form>/g)].map((m) => m[0]);
	assert.equal(forms.length, 2, 'Approve and Deny forms changed');
	for (const f of forms) assert.doesNotMatch(f, /Copy (name|email)/);
	assert.deepEqual(copyLabels(withoutForms(card)), ['Copy name', 'Copy email']);
	const at = (s: string) => card.indexOf(s);
	const order = [
		at('Ada Byron'),
		at('aria-label="Copy name"'),
		card.indexOf('ada@example.org', at('aria-label="Copy name"')),
		at('aria-label="Copy email"'),
		at('action="?/approve"')
	];
	assert.ok(
		order.every((n) => n >= 0),
		`missing an element: ${order}`
	);
	assert.deepEqual(
		[...order].sort((a, b) => a - b),
		order,
		'name, copy name, email, copy email, actions out of order'
	);
});

const doc = (p: string) => readFileSync(new URL(`../../../../../../${p}`, import.meta.url), 'utf8');

test('F6 R6: THIRD_PARTY_NOTICES.md carries Heroicons, its coverage and its MIT license', () => {
	const section = doc('THIRD_PARTY_NOTICES.md')
		.split(/^## Heroicons$/m)[1]
		?.split(/^## /m)[0];
	assert.ok(section, 'no Heroicons entry');
	assert.match(section, /\(https:\/\/github\.com\/tailwindlabs\/heroicons\)/);
	assert.match(section, /`src\/lib\/components\/`/);
	assert.match(section, /`src\/routes\/`/);
	assert.match(section, /`document-duplicate` and `check`/);
	assert.match(section, /CopyButton\.svelte/);
	assert.match(section, /^MIT License$/m);
	assert.match(section, /^Copyright \(c\) Tailwind Labs, Inc\.$/m);
	assert.match(section, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('F6 R7: the Admins bullet in docs/features.md describes the copy buttons', () => {
	const section = doc('docs/features.md')
		.split(/^## Membership requests$/m)[1]
		?.split(/^## /m)[0];
	const admins = section?.split('\n').find((l) => l.startsWith('- **Admins**'));
	assert.ok(admins, 'no Admins bullet');
	assert.match(admins, /copy button after the name and another after the email/);
	assert.match(admins, /name button appears only when the request has a name/);
	assert.match(admins, /secure origin \(HTTPS or `localhost`\)/);
	assert.match(admins, /announces that the copy failed/);
});
