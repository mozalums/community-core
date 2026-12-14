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

async function setup(form: unknown = null) {
  const browser = await launchChromium();
  const page = await browser.newPage();
  await page.route('https://review.test/**', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/places')) return route.fulfill({json:[SF]});
    if (route.request().method() === 'POST') return route.fulfill({json:{type:'success', data:{place:SF}}});
    return route.fulfill({contentType:'text/html',body:'<!doctype html><html><body></body></html>'});
  });
  await page.goto('https://review.test/group/example/admin/location');
  await page.evaluate((fixture: Window['fixture']) => { window.fixture = fixture; }, {data:{group:{slug:'example'},values:VALUES},form});
  await page.addScriptTag({content:await bundle()});
  return {browser,page};
}
test('F8 R4: live preview follows the selected city, modes and unsaved thresholds', async () => {
  const {browser,page} = await setup();
  try {
    await page.locator('#preview-city').fill('San Francisco');
    await page.getByRole('option').click();
    await page.waitForFunction(() => document.querySelector('[data-preview-line]')?.textContent?.includes('50 km'));
    await page.locator('[name="mode"][value="scaled"]').check();
    assert.match(await page.locator('[data-preview-line]').innerText(), /60 km/);
    await page.locator('[name="tier2_pop"]').fill('900000');
    assert.match(await page.locator('[data-preview-line]').innerText(), /30 km/);
    await page.locator('[name="enabled"]').uncheck();
    assert.match(await page.locator('[data-preview-line]').innerText(), /only members in this city/);
  } finally { await browser.close(); }
});
test('F8 R4: clearing the city after Preview then Save clears the previous preview', async () => {
  const {browser,page} = await setup({previewed:true,values:VALUES,city:'San Francisco',place:SF,line:SF.label+': 827,526 people, 50 km'});
  try {
    assert.equal(await page.locator('[name="city:place"]').inputValue(), String(SF.id));
    await page.evaluate((values: typeof VALUES) => window.setForm({saved:true,values}),VALUES);
    await page.waitForFunction(() => document.body.textContent.includes('Saved.'));
    console.log('after save', {city:await page.locator('#preview-city').inputValue(), line:await page.locator('[data-preview-line]').innerText()});
    await page.locator('#preview-city').fill('');
    await page.locator('#preview-city').dispatchEvent('input');
    assert.equal((await page.locator('[data-preview-line]').innerText()).trim(), '');
  } finally { await browser.close(); }
});

test('F8 R4 invariant: clearing a previewed city clears feedback for that city', async () => {
  const {browser,page} = await setup({previewed:true,values:VALUES,city:'San Francisco',place:SF,line:SF.label+': 827,526 people, 50 km'});
  try {
    await page.locator('#preview-city').fill('');
    const state = {
      city: await page.locator('#preview-city').inputValue(),
      picks: await page.locator('[name="city:place"]').count(),
      feedback: (await page.locator('[data-preview-line]').innerText()).trim()
    };
    console.log('after clearing a previewed city', state);
    assert.deepEqual(state, {city:'',picks:0,feedback:''});
  } finally { await browser.close(); }
});

test('F8 R4 invariant: editing an unmatched city clears feedback for the old query', async () => {
  const {browser,page} = await setup({previewed:true,values:VALUES,city:'NoSuchCity',place:null,line:null});
  try {
    assert.match(await page.locator('[data-preview-line]').innerText(), /NoSuchCity/);
    await page.locator('#preview-city').fill('San Francisco');
    await page.getByRole('option').waitFor();
    const state = {
      city: await page.locator('#preview-city').inputValue(),
      picks: await page.locator('[name="city:place"]').count(),
      feedback: (await page.locator('[data-preview-line]').innerText()).trim()
    };
    console.log('after editing an unmatched city', state);
    assert.deepEqual(state, {city:'San Francisco',picks:0,feedback:''});
  } finally { await browser.close(); }
});
