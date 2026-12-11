// Mounts the requests page in Chromium with the repository's compiled CSS and
// measures hit boxes, because DOM order alone cannot show a copy button drawn
// on top of Approve, the reason field or Deny.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { compile } from 'svelte/compiler';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import type { Browser, Page } from 'playwright-core';

function repoRoot(dir: string): string {
	while (!existsSync(path.join(dir, 'package.json'))) {
		const parent = path.dirname(dir);
		if (parent === dir) throw new Error(`no package.json above ${import.meta.dirname}`);
		dir = parent;
	}
	return dir;
}
const root = repoRoot(import.meta.dirname);
const { launchChromium } = (await import(
	pathToFileURL(path.join(root, 'scripts', 'chromium.ts')).href
)) as typeof import('../../../../../../scripts/chromium');
const { default: config } = await import(pathToFileURL(path.join(root, 'tailwind.config.js')).href);

const appCss = path.join(root, 'src/lib/styles/app.css');
const css =
	(await postcss([tailwindcss(config)]).process(readFileSync(appCss, 'utf8'), { from: appCss }))
		.css + readFileSync(path.join(root, 'skin/default/theme.css'), 'utf8');

const pageFile = path.join(import.meta.dirname, '+page.svelte');
const bundle = await build({
	configFile: false,
	logLevel: 'silent',
	plugins: [
		{
			name: 'requests-layout-harness',
			resolveId(id: string) {
				if (id === 'entry' || id === '$app/forms') return id;
				if (id.startsWith('$lib/')) return path.join(root, 'src/lib', id.slice(5));
			},
			load(id: string) {
				if (id === 'entry')
					return `import { mount, flushSync } from 'svelte';
import Page from ${JSON.stringify(pageFile)};
window.start = (data) => { mount(Page, { target: document.querySelector('main'), props: { data, form: null } }); flushSync(); };`;
				if (id === '$app/forms')
					return `export function enhance(form) { const stop = (e) => e.preventDefault(); form.addEventListener('submit', stop); return { destroy() { form.removeEventListener('submit', stop); } }; }`;
			},
			transform(code: string, id: string) {
				if (id.endsWith('.svelte')) return compile(code, { filename: id, generate: 'client' }).js;
			}
		}
	],
	build: {
		write: false,
		minify: false,
		rollupOptions: { input: 'entry', output: { format: 'iife', name: 'Layout' } }
	}
});
const script = (bundle as { output: { type: string; code: string }[] }).output.find(
	(x) => x.type === 'chunk'
)!.code;

const LONG = 'x'.repeat(48);
const requests = [
	{ id: '00000000-0000-4000-8000-000000000001', name: 'Ada', email: 'ada@example.org' },
	{ id: '00000000-0000-4000-8000-000000000002', name: LONG, email: `${LONG}@example.org` },
	{ id: '00000000-0000-4000-8000-000000000003', name: '', email: `${LONG}@example.org` },
	{
		id: '00000000-0000-4000-8000-000000000004',
		name: 'Augusta Ada King, Countess of Lovelace, née Byron',
		email: 'ada@example.org'
	}
].map((r) => ({ ...r, priorDenials: [], details: [] }));

type Box = { left: number; top: number; right: number; bottom: number };
type Card = { li: Box; copies: Box[]; actions: Box[] };

let browser: Browser;
let page: Page;

before(async () => {
	browser = await launchChromium();
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.setContent(
		'<!doctype html><html><body><main class="mx-auto w-full max-w-5xl px-4 py-8"></main></body></html>'
	);
	await page.addStyleTag({ content: css });
	await page.addScriptTag({ content: script });
	await page.evaluate(
		(data) => (window as unknown as { start: (d: unknown) => void }).start(data),
		{ group: { slug: 'g', name: 'Group' }, loadError: null, requests }
	);
});
after(() => browser?.close());

// A source string, not a function: tsx wraps named inner functions in a
// `__name` helper that does not exist in the page.
const MEASURE = `(() => {
	const box = (el) => {
		const r = el.getBoundingClientRect();
		return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
	};
	return [...document.querySelectorAll('li')].map((li) => ({
		li: box(li),
		copies: [...li.querySelectorAll('button[type="button"]')].map(box),
		actions: [...li.querySelectorAll('form button, form input:not([type="hidden"])')].map(box)
	}));
})()`;

async function measure(width: number): Promise<Card[]> {
	await page.setViewportSize({ width, height: 900 });
	return page.evaluate(MEASURE) as Promise<Card[]>;
}

const intersects = (a: Box, b: Box) =>
	Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
	Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);

test('F6 R4/R5: no copy button touches an action control or leaves its card, from 320px to 1280px', async () => {
	for (let width = 320; width <= 1280; width += 10) {
		for (const [i, card] of (await measure(width)).entries()) {
			assert.ok(card.copies.length > 0, `card ${i} has no copy button`);
			for (const copy of card.copies) {
				assert.ok(
					copy.left >= card.li.left && copy.right <= card.li.right,
					`card ${i} at ${width}px: a copy button leaves the card`
				);
				for (const action of card.actions)
					assert.ok(
						!intersects(copy, action),
						`card ${i} at ${width}px: a copy button overlaps an action control`
					);
			}
		}
	}
});

test('F6 R4: where the row fits, the actions stay top-right beside the name', async () => {
	const [ada] = await measure(1024);
	const top = Math.min(...ada.actions.map((a) => a.top));
	const right = Math.max(...ada.actions.map((a) => a.right));
	const padding = 17; // 1px border + p-4
	assert.ok(
		Math.abs(top - (ada.li.top + padding)) < 1,
		`actions start at ${top}, not the card top`
	);
	assert.ok(
		Math.abs(right - (ada.li.right - padding)) < 1,
		`actions end at ${right}, not the card edge`
	);
	assert.ok(top < ada.copies[0].bottom, 'actions dropped below the name row');
});

test('F6 R4: on a narrow card the actions wrap below the name and email', async () => {
	const [ada] = await measure(390);
	const textBottom = Math.max(...ada.copies.map((c) => c.bottom));
	for (const action of ada.actions)
		assert.ok(action.top >= textBottom, 'an action control sits beside the text on a 390px card');
});
