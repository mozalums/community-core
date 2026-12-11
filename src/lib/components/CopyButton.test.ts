// Mounts CopyButton in Chromium under Playwright's fake clock, with
// navigator.clipboard replaced per test, and reads the glyph, the live region
// and the page's live timers from the DOM after real clicks.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { compile } from 'svelte/compiler';
import type { Page } from 'playwright-core';

function repoRoot(dir: string): string {
	while (!existsSync(path.join(dir, 'package.json'))) {
		const parent = path.dirname(dir);
		if (parent === dir) throw new Error(`no package.json above ${import.meta.dirname}`);
		dir = parent;
	}
	return dir;
}
const { launchChromium } = (await import(
	pathToFileURL(path.join(repoRoot(import.meta.dirname), 'scripts', 'chromium.ts')).href
)) as typeof import('../../../scripts/chromium');

const component = path.join(import.meta.dirname, 'CopyButton.svelte');

const bundle = await build({
	configFile: false,
	logLevel: 'silent',
	plugins: [
		{
			name: 'copy-button-harness',
			resolveId: (id: string) => (id === 'entry' ? id : undefined),
			load(id: string) {
				if (id === 'entry')
					return `import { mount, unmount, flushSync } from 'svelte';
import CopyButton from ${JSON.stringify(component)};
window.start = (props) => { window.app = mount(CopyButton, { target: document.body, props }); flushSync(); };
window.stop = () => { unmount(window.app); flushSync(); };`;
			},
			transform(code: string, id: string) {
				if (id.endsWith('.svelte'))
					return compile(code, { filename: id, generate: 'client' }).js.code;
			}
		}
	],
	build: {
		write: false,
		minify: false,
		rollupOptions: { input: 'entry', output: { format: 'iife', name: 'Harness' } }
	}
});
const script = (bundle as { output: { type: string; code: string }[] }).output.find(
	(x) => x.type === 'chunk'
)!.code;

const browser = await launchChromium();
after(() => browser.close());

type Clipboard = 'ok' | 'reject' | 'absent';
const FAILED = 'Copy failed, select the text instead';

// Plain source rather than a function: tsx would wrap a TypeScript function's
// inner declarations in a __name helper the page does not have.
const SETUP = `function (mode) {
	window.writes = [];
	window.rejections = [];
	addEventListener('unhandledrejection', (e) => window.rejections.push(String(e.reason)));
	// Every delayed timer the page holds, so a test can see one left running.
	// Svelte's own zero-delay event bookkeeping is not one of them.
	window.live = new Set();
	const set = window.setTimeout;
	const clear = window.clearTimeout;
	window.setTimeout = (fn, ms) => {
		const id = set(() => { window.live.delete(id); fn(); }, ms);
		if (ms > 0) window.live.add(id);
		return id;
	};
	window.clearTimeout = (id) => { window.live.delete(id); clear(id); };
	const value = mode === 'absent' ? undefined : {
		writeText: (t) => {
			window.writes.push(t);
			return mode === 'ok' ? Promise.resolve() : Promise.reject(new DOMException('denied'));
		}
	};
	Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}`;

async function mounted(text: string, label: string, clipboard: Clipboard = 'ok') {
	const page: Page = await browser.newPage();
	const errors: string[] = [];
	const requests: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	page.on('request', (r) => requests.push(r.url()));
	// Time stands still from here; only runFor moves it.
	await page.clock.install({ time: 0 });
	await page.clock.pauseAt(1000);
	await page.setContent('<!doctype html><html><body></body></html>');
	await page.evaluate(`(${SETUP})(${JSON.stringify(clipboard)})`);
	await page.addScriptTag({ content: script });
	await page.evaluate((p) => (window as any).start(p), { text, label });
	const button = page.locator('button');
	return {
		page,
		button,
		errors,
		requests,
		click: async () => {
			await button.click();
			// Let the writeText promise settle before reading the DOM.
			await page.evaluate(() => new Promise((r) => queueMicrotask(() => r(null))));
		},
		glyph: () => page.locator('svg').getAttribute('data-glyph'),
		announced: () => page.locator('[aria-live="polite"]').textContent(),
		writes: () => page.evaluate(() => (window as any).writes as string[]),
		timers: () => page.evaluate(() => (window as any).live.size as number),
		rejections: () => page.evaluate(() => (window as any).rejections as string[]),
		advance: (ms: number) => page.clock.runFor(ms)
	};
}

test('F6 R1: one type="button" named by label, with the copy glyph drawn as Heroicons mini', async () => {
	const b = await mounted('ada@example.org', 'Copy email');
	assert.equal(await b.button.count(), 1);
	assert.equal(await b.button.getAttribute('type'), 'button');
	assert.equal(await b.button.getAttribute('aria-label'), 'Copy email');
	assert.equal(await b.button.getAttribute('title'), 'Copy email');
	assert.equal(
		await b.page.getByRole('button', { name: 'Copy email', exact: true }).count(),
		1,
		'accessible name is not the label'
	);
	const svg = b.page.locator('button svg');
	assert.equal(await svg.getAttribute('data-glyph'), 'document-duplicate');
	assert.equal(await svg.getAttribute('aria-hidden'), 'true');
	assert.equal(await svg.getAttribute('fill'), 'currentColor');
	assert.equal(await svg.getAttribute('viewBox'), '0 0 20 20');
	assert.match((await svg.getAttribute('class'))!, /\bsize-4\b/);
	const cls = (await b.button.getAttribute('class'))!.split(/\s+/);
	for (const c of [
		'text-gray-400',
		'hover:text-gray-600',
		'dark:text-neutral-500',
		'dark:hover:text-neutral-300'
	])
		assert.ok(cls.includes(c), `missing ${c}`);
	assert.ok(!cls.some((c) => /outline-none|ring-0/.test(c)), 'focus ring suppressed');
	assert.equal(await b.announced(), '');
	await b.page.close();
});

test('F6 R2: a click writes the exact text, untrimmed', async () => {
	const b = await mounted('  Ada Byron \n', 'Copy name');
	await b.click();
	assert.deepEqual(await b.writes(), ['  Ada Byron \n']);
	await b.page.close();
});

test('F6 R2: success shows the check and announces Copied, then reverts after 1.5 s', async () => {
	const b = await mounted('ada@example.org', 'Copy email');
	await b.click();
	assert.equal(await b.glyph(), 'check');
	assert.equal(await b.announced(), 'Copied');
	await b.advance(1499);
	assert.equal(await b.glyph(), 'check', 'reverted before 1.5 s');
	await b.advance(1);
	assert.equal(await b.glyph(), 'document-duplicate');
	assert.equal(await b.announced(), '');
	assert.equal(await b.timers(), 0);
	await b.page.close();
});

test('F6 R2: two rapid clicks keep one timer and revert 1.5 s after the second', async () => {
	const b = await mounted('ada@example.org', 'Copy email');
	await b.click();
	await b.advance(1000);
	await b.click();
	assert.equal(await b.timers(), 1, 'two timers running');
	await b.advance(1000);
	assert.equal(await b.glyph(), 'check', 'reverted on the first click timer');
	await b.advance(499);
	assert.equal(await b.glyph(), 'check');
	await b.advance(1);
	assert.equal(await b.glyph(), 'document-duplicate');
	assert.equal(await b.timers(), 0);
	assert.deepEqual(await b.writes(), ['ada@example.org', 'ada@example.org']);
	await b.page.close();
});

test('F6 R2: unmounting during the 1.5 s clears the timer', async () => {
	const b = await mounted('ada@example.org', 'Copy email');
	await b.click();
	assert.equal(await b.timers(), 1);
	await b.page.evaluate(() => (window as any).stop());
	assert.equal(await b.timers(), 0, 'timer left running after unmount');
	await b.advance(2000);
	assert.deepEqual(b.errors, []);
	await b.page.close();
});

test('F6 R3: a rejected write or a missing clipboard keeps the copy glyph and announces the failure', async () => {
	for (const mode of ['reject', 'absent'] as const) {
		const b = await mounted('ada@example.org', 'Copy email', mode);
		await b.click();
		assert.equal(await b.glyph(), 'document-duplicate', `${mode}: glyph changed`);
		assert.equal(await b.announced(), FAILED, `${mode}: failure not announced`);
		await b.advance(2000);
		assert.equal(await b.glyph(), 'document-duplicate');
		assert.deepEqual(b.errors, [], `${mode}: uncaught error`);
		assert.deepEqual(await b.rejections(), [], `${mode}: unhandled rejection`);
		assert.deepEqual(b.requests, [], `${mode}: made a request`);
		assert.equal(await b.timers(), 0);
		await b.page.close();
	}
});
