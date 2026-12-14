import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));
const { compile } = require('svelte/compiler');
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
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
  const stubs: Record<string, string> = {
    '$app/forms': 'export const enhance = () => ({ destroy() {} }); export const deserialize = JSON.parse;'
  };
  const harness = `<script>
    import Page from '${root}/src/routes/group/[slug]/admin/location/+page.svelte';
    let form = $state(window.fixture.form);
    const data = window.fixture.data;
    window.setForm = (next) => { form = next; };
  </script><Page {data} {form} />`;
  const out = await build({
    stdin: { contents: "import { mount, flushSync } from 'svelte'; import Wrapper from 'review:harness'; mount(Wrapper,{target:document.body}); flushSync();", resolveDir:root },
    bundle: true, write: false, format: 'iife', platform: 'browser', conditions: ['browser'],
    plugins: [{ name: 'svelte', setup(b: any) {
      b.onResolve({filter:/^review:harness$/}, () => ({path:'harness',namespace:'harness'}));
      b.onLoad({filter:/.*/,namespace:'harness'}, () => ({contents:compile(harness,{filename:path.join(root,'Harness.svelte'),generate:'client'}).js.code,resolveDir:root}));
      b.onResolve({filter: /^\$(app|lib)\//}, ({path:p}: {path:string}) => {
        if (p in stubs) return {path:p,namespace:'stub'};
        if (p.startsWith('$lib/')) return {path:path.join(root,'src/lib',p.slice(5)) + (path.extname(p) ? '' : '.ts')};
      });
      b.onLoad({filter:/.*/,namespace:'stub'}, ({path:p}: {path:string}) => ({contents:stubs[p],resolveDir:root}));
      b.onLoad({filter:/\.svelte$/}, ({path:file}: {path:string}) => ({contents:compile(readFileSync(file,'utf8'),{filename:file,generate:'client'}).js.code,resolveDir:path.dirname(file)}));
    }}]
  });
  return out.outputFiles[0].text;
}

// A population answer still in flight when the server answers an action
// must not bring back a preview for the city that answer dropped.
test('F8 R4 invariant: a population reply arriving after Save restores no preview', async () => {
  const browser = await launchChromium();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let posted!: () => void;
  const asked = new Promise<void>((r) => (posted = r));
  try {
    const page = await browser.newPage();
    await page.route('https://review.test/**', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/places')) return route.fulfill({ json: [SF] });
      if (route.request().method() === 'POST') {
        posted();
        await held;
        return route.fulfill({ json: { type: 'success', data: { place: SF } } });
      }
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
    });
    await page.goto('https://review.test/group/example/admin/location');
    await page.evaluate((fixture: Window['fixture']) => { window.fixture = fixture; }, { data: { group: { slug: 'example' }, values: VALUES }, form: null });
    await page.addScriptTag({ content: await bundle() });
    await page.locator('#preview-city').fill('San Francisco');
    await page.getByRole('option').click();
    await asked;
    await page.evaluate((values: typeof VALUES) => window.setForm({ saved: true, values }), VALUES);
    await page.waitForFunction(() => document.body.textContent?.includes('Saved.'));
    release();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#preview-city').inputValue(), '');
    assert.equal((await page.locator('[data-preview-line]').innerText()).trim(), '');
  } finally {
    release?.();
    await browser.close();
  }
});
