import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));
const { compile } = require('svelte/compiler');
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
const formsPath = realpathSync(path.join(root, 'node_modules/@sveltejs/kit/src/runtime/app/forms.js'));
const { stringify } = await import(pathToFileURL(createRequire(formsPath).resolve('devalue')).href);
const { launchChromium } = await import(path.join(root, 'scripts/chromium.ts'));

type Place = { id: number; label: string; population: number };
const SF: Place = { id: 5391959, label: 'San Francisco, California, United States', population: 827526 };
const VALUES = { enabled: true, scaled: false, km: '50', tier1Pop: '50000', tier1Km: '15', tier2Pop: '500000', tier2Km: '30', tier3Km: '60' };
declare global {
  interface Window {
    fixture: { data: { group: { slug: string }; values: typeof VALUES }; form: unknown };
    setForm: (next: unknown) => void;
  }
}

async function bundle() {
  const harness = `<script>
    import Page from '${root}/src/routes/group/[slug]/admin/location/+page.svelte';
    let form = $state(window.fixture.form);
    const data = window.fixture.data;
    window.setForm = (next) => { form = next; };
  </script><Page {data} {form} />`;
  const stubs: Record<string, string> = {
    './navigation.js': 'export const invalidateAll = async () => {};',
    '../client/client.js': 'export const app = { decoders: {} }; export const applyAction = async (result) => window.setForm(result.data);',
    '../server/app.js': 'export const app = { decoders: {} };'
  };
  const out = await build({
    stdin: { contents: "import { mount, flushSync } from 'svelte'; import Wrapper from 'review:harness'; mount(Wrapper,{target:document.body}); flushSync();", resolveDir: root },
    bundle: true, write: false, format: 'iife', platform: 'browser', conditions: ['browser'],
    plugins: [{ name: 'svelte', setup(b: any) {
      b.onResolve({ filter: /^review:harness$/ }, () => ({ path: 'harness', namespace: 'harness' }));
      b.onLoad({ filter: /.*/, namespace: 'harness' }, () => ({ contents: compile(harness, { filename: path.join(root, 'Harness.svelte'), generate: 'client' }).js.code, resolveDir: root }));
      b.onResolve({ filter: /^\$(app|lib)\// }, ({ path: p }: { path: string }) => {
        if (p === '$app/forms') return { path: formsPath };
        if (p.startsWith('$lib/')) return { path: path.join(root, 'src/lib', p.slice(5)) + (path.extname(p) ? '' : '.ts') };
      });
      b.onResolve({ filter: /^\./ }, ({ path: p, importer }: { path: string; importer: string }) => {
        if (importer.endsWith('/runtime/app/forms.js') && p in stubs) return { path: p, namespace: 'stub' };
      });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: p }: { path: string }) => ({ contents: stubs[p], resolveDir: root }));
      b.onLoad({ filter: /\.svelte$/ }, ({ path: file }: { path: string }) => ({ contents: compile(readFileSync(file, 'utf8'), { filename: file, generate: 'client' }).js.code, resolveDir: path.dirname(file) }));
    }}]
  });
  return out.outputFiles[0].text;
}

for (const scenario of [
  { edit: 'clear', name: 'a pending Preview button response cannot restore a cleared selection' },
  { edit: 'city', name: 'a pending Preview button response cannot restore feedback for edited unmatched text' },
  { edit: 'radius', name: 'a pending Preview button response cannot discard an unsaved radius edit' },
  { edit: 'none', name: 'a current Preview button response still applies' }
] as const) {
  test(`F8 R4: ${scenario.name}`, async () => {
    const matched = scenario.edit !== 'city';
    const browser = await launchChromium();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let requested!: () => void;
    const asked = new Promise<void>((r) => (requested = r));
    const city = matched ? 'San Francisco' : 'NoSuchCity';
    const result = { previewed: true, values: VALUES, city, place: matched ? SF : null, line: matched ? `${SF.label}: 827,526 people, 50 km` : null };
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error: Error) => errors.push(error.message));
      await page.route('https://review.test/**', async (route: any) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/places')) return route.fulfill({ json: [] });
        if (route.request().method() === 'POST') {
          assert.equal(url.search, '?/preview');
          requested();
          await held;
          return route.fulfill({ json: { type: 'success', status: 200, data: stringify(result) } });
        }
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
      });
      await page.goto('https://review.test/group/example/admin/location');
      await page.evaluate((fixture: Window['fixture']) => { window.fixture = fixture; }, { data: { group: { slug: 'example' }, values: VALUES }, form: scenario.edit === 'none' ? null : result });
      await page.addScriptTag({ content: await bundle() });
      if (scenario.edit === 'none') await page.locator('#preview-city').fill('San Francisco');
      else if (matched) await page.locator('[name="city:place"]').waitFor({ state: 'attached' });
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await asked;
      const settled = new Promise<void>((resolve) => {
        const done = (request: any) => { if (request.method() === 'POST') resolve(); };
        page.on('requestfinished', done);
        page.on('requestfailed', done);
      });
      const next = scenario.edit === 'clear' ? '' : scenario.edit === 'city' ? 'New York' : SF.label;
      if (scenario.edit === 'clear' || scenario.edit === 'city') {
        await page.locator('#preview-city').fill(next);
        assert.equal((await page.locator('[data-preview-line]').innerText()).trim(), '');
      } else if (scenario.edit === 'radius') {
        await page.locator('[name="km"]').fill('80');
        assert.match(await page.locator('[data-preview-line]').innerText(), /80 km/);
      }
      release();
      await settled;
      await page.waitForTimeout(250);
      assert.deepEqual(errors, []);
      const actual = {
        city: await page.locator('#preview-city').inputValue(),
        picks: await page.locator('[name="city:place"]').count(),
        km: await page.locator('[name="km"]').inputValue(),
        feedback: (await page.locator('[data-preview-line]').innerText()).trim()
      };
      console.log('after the Preview response', scenario.edit, actual);
      const keptPick = scenario.edit === 'radius' || scenario.edit === 'none';
      const km = scenario.edit === 'radius' ? '80' : '50';
      assert.deepEqual(actual, {
        city: next,
        picks: keptPick ? 1 : 0,
        km,
        feedback: keptPick ? `${SF.label}: 827,526 people, ${km} km` : ''
      });
    } finally {
      release?.();
      await browser.close();
    }
  });
}
