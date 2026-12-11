import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compile } from 'svelte/compiler';
import { launchChromium } from '../../../scripts/chromium';

const root = process.cwd();
const harness = `<script>
import PlacePicker from './src/lib/components/PlacePicker.svelte';
let person = $state({ city: 'Paris', place: { id: 2988507, label: 'Paris, Île-de-France, France' } });
const form = null;
</script>
<button type="button" onclick={() => person = { city: 'Toronto', place: { id: 6167865, label: 'Toronto, Ontario, Canada' } }}>Next member</button>
<form>
{#key form}<PlacePicker id="city" name="city" label="City" value={person.city} place={person.place} endpoint="/group/example/places" />{/key}
<button type="button">Other control</button>
</form>`;

async function bundle(): Promise<string> {
  const require = createRequire(path.join(root, 'package.json'));
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const js = (code: string, filename: string) => compile(code, { filename, generate: 'client' }).js.code;
  const out = await build({
    stdin: { contents: "import { mount, flushSync } from 'svelte'; import Harness from 'harness'; mount(Harness, { target: document.body }); flushSync();", resolveDir: root },
    bundle: true, write: false, format: 'iife', platform: 'browser', conditions: ['browser'],
    plugins: [{ name: 'svelte', setup(b: any) {
      b.onResolve({ filter: /^harness$/ }, () => ({ path: 'harness', namespace: 'harness' }));
      b.onLoad({ filter: /.*/, namespace: 'harness' }, () => ({ contents: js(harness, path.join(root, 'harness.svelte')), resolveDir: root }));
      b.onLoad({ filter: /\.svelte$/ }, ({ path: file }: { path: string }) => ({ contents: js(readFileSync(file, 'utf8'), file), resolveDir: path.dirname(file) }));
    }}]
  });
  return out.outputFiles[0].text;
}

async function mounted(fn: (page: any) => Promise<void>) {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto('about:blank');
    await page.evaluate(() => {
      (window as any).pending = [];
      window.fetch = (url: any) => new Promise(resolve => (window as any).pending.push({ url, resolve }));
    });
    await page.addScriptTag({ content: await bundle() });
    await fn(page);
  } finally { await browser.close(); }
}

test('review R5: a reused picker posts the newly loaded member place', () => mounted(async page => {
  await page.getByRole('button', { name: 'Next member' }).click();
  assert.deepEqual(await page.locator('form').evaluate((el: HTMLFormElement) => Object.fromEntries(new FormData(el))), {
    city: 'Toronto, Ontario, Canada', 'city:place': '6167865'
  });
}));

test('review R5: editing the query immediately retires its old selectable suggestions', () => mounted(async page => {
  const box = page.getByRole('combobox');
  await box.fill('par');
  await page.waitForFunction(() => (window as any).pending.length === 1);
  await page.evaluate("window.pending[0].resolve({ ok: true, json: async () => [{ id: 2988507, label: 'Paris, Île-de-France, France' }] })");
  await page.getByRole('option').waitFor();
  await box.evaluate((el: HTMLInputElement) => {
    el.value = 'tor';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  assert.deepEqual(await page.locator('form').evaluate((el: HTMLFormElement) => Object.fromEntries(new FormData(el))), { city: 'tor' });
}));

test('review R5: an answer arriving after blur does not reopen the list', () => mounted(async page => {
  const box = page.getByRole('combobox');
  await box.fill('par');
  await page.waitForFunction(() => (window as any).pending.length === 1);
  await page.getByRole('button', { name: 'Other control' }).click();
  await page.evaluate("window.pending[0].resolve({ ok: true, json: async () => [{ id: 2988507, label: 'Paris, Île-de-France, France' }] })");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await box.getAttribute('aria-expanded'), 'false');
}));
