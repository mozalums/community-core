import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compile } from 'svelte/compiler';
import { launchChromium } from '../../../scripts/chromium';

const ID = '00000000-0000-4000-8000-0000000000aa';
const harness = `<script>
import Page from './src/routes/group/[slug]/members/[id]/edit/+page.svelte';
let data = $state(window.fixture.data);
const form = null;
</script>
<button type="button" onclick={() => data = { ...data, id: '00000000-0000-4000-8000-0000000000bb', ref: '00000000-0000-4000-8000-0000000000bb', editName: 'Bea' }}>Next member</button>
<Page {data} {form} />`;

async function bundle() {
  const root = process.cwd();
  const require = createRequire(path.join(root, 'package.json'));
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const js = (code: string, filename: string) => compile(code, { filename, generate: 'client' }).js.code;
  const stubs: Record<string, string> = {
    '$app/forms': 'export const enhance = () => ({ destroy() {} });',
    '$app/stores': `export const page = { subscribe(fn) { fn({url:new URL('http://localhost/group/example/members/${ID}/edit')}); return ()=>{}; } };`,
    '$lib/group-nav': "export const groupBase = () => '/group/example';"
  };
  const out = await build({
    stdin: { contents: "import { mount, flushSync } from 'svelte'; import Harness from 'harness'; mount(Harness, { target: document.body }); flushSync();", resolveDir: root },
    bundle: true, write: false, format: 'iife', platform: 'browser', conditions: ['browser'],
    plugins: [{ name: 'svelte', setup(b: any) {
      b.onResolve({ filter: /^harness$/ }, () => ({ path: 'harness', namespace: 'harness' }));
      b.onLoad({ filter: /.*/, namespace: 'harness' }, () => ({ contents: js(harness, path.join(root, 'harness.svelte')), resolveDir: root }));
      b.onResolve({ filter: /^\$(app|lib)\// }, ({path: p}: {path: string}) => {
        if (p in stubs) return {path:p, namespace:'stub'};
        if (p.startsWith('$lib/components/') && !p.endsWith('/PlacePicker.svelte')) return {path:p, namespace:'blank'};
        if (p.startsWith('$lib/')) return {path:path.join(root,'src/lib',p.slice(5)) + (path.extname(p) ? '' : '.ts')};
      });
      b.onLoad({filter:/.*/,namespace:'stub'}, ({path:p}: {path:string}) => ({contents:stubs[p],resolveDir:root}));
      b.onLoad({filter:/.*/,namespace:'blank'}, () => ({contents:js('<span></span>',path.join(root,'empty.svelte')),resolveDir:root}));
      b.onLoad({filter:/\.svelte$/}, ({path:file}: {path:string}) => ({contents:js(readFileSync(file,'utf8'),file),resolveDir:path.dirname(file)}));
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
    await page.evaluate(id => {
      (window as any).fixture = {data: {
        id, ref: id, group: {id:'g',slug:'example',name:'Example'}, editName:'Ada',
        fields:[{name:'city',label:'City',value:'Paris',options:'places'}],
        place:{field:'city',current:{id:2988507,label:'Paris, Île-de-France, France'},unmatched:false},
        affiliations:{options:[],checks:{},other:'',publicProfile:false,asked:false,hasOther:false,hasPublicProfile:false}
      }};
      (window as any).pending = [];
      window.fetch = (url: any) => new Promise(resolve => (window as any).pending.push({url,resolve}));
    }, ID);
    await page.addScriptTag({content: await bundle()});
    await fn(page);
  } finally { await browser.close(); }
}

test('round2 R5: Escape retires a request before the first suggestions open', () => mounted(async page => {
  const box = page.getByRole('combobox');
  await box.fill('par');
  await page.waitForFunction(() => (window as any).pending.length === 1);
  await box.press('Escape');
  await page.evaluate("window.pending[0].resolve({ ok: true, json: async () => [{ id: 2988507, label: 'Paris, Île-de-France, France' }] })");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await box.getAttribute('aria-expanded'), 'false');
}));

test('round2 R5: a local pick does not transfer to another member with the same stored location', () => mounted(async page => {
  const box = page.getByRole('combobox');
  await box.fill('tor');
  await page.waitForFunction(() => (window as any).pending.length === 1);
  await page.evaluate("window.pending[0].resolve({ ok: true, json: async () => [{ id: 6167865, label: 'Toronto, Ontario, Canada' }] })");
  await page.getByRole('option').click();
  await page.getByRole('button', { name: 'Next member', exact: true }).click();
  const posted = await page.locator('form[action="?/save"]').evaluate((el: HTMLFormElement) => Object.fromEntries(new FormData(el)));
  assert.equal(posted['city:place'], '2988507', JSON.stringify(posted));
  assert.equal(posted.city, 'Paris, Île-de-France, France');
}));
