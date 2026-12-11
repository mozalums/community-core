import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { compile } from 'svelte/compiler';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

const root = process.cwd();
const { default: config } = await import(pathToFileURL(path.join(root, 'tailwind.config.js')).href);
const { launchChromium } = await import(pathToFileURL(path.join(root, 'scripts/chromium.ts')).href);
const filename = path.join(root, 'src/routes/group/[slug]/admin/requests/+page.svelte');
const css = (await postcss([tailwindcss(config)]).process(readFileSync(path.join(root, 'src/lib/styles/app.css'), 'utf8'), { from: path.join(root, 'src/lib/styles/app.css') })).css + readFileSync(path.join(root, 'skin/default/theme.css'), 'utf8');
const result = await build({
 configFile: false, logLevel: 'silent',
 plugins: [{
  name: 'f6-layout-audit',
  resolveId(id) {
   if (['entry', '$app/forms'].includes(id)) return id;
   if (id.startsWith('$lib/')) return path.join(root, 'src/lib', id.slice(5));
  },
  load(id) {
   if (id === 'entry') return `import { mount, flushSync } from 'svelte'; import Page from ${JSON.stringify(filename)}; window.start = data => { mount(Page, {target:document.querySelector('main'),props:{data,form:null}}); flushSync(); };`;
   if (id === '$app/forms') return `export function enhance(form, submit) { const handler = e => { e.preventDefault(); window.submits.push(form.getAttribute('action')); submit({}); }; form.addEventListener('submit', handler); return {destroy(){form.removeEventListener('submit',handler)}}; }`;
  },
  transform(code, id) { if (id.endsWith('.svelte')) return compile(code, { filename: id, generate: 'client' }).js.code; }
 }],
 build: { write: false, minify: false, rollupOptions: { input: 'entry', output: { format: 'iife', name: 'Audit' } } }
});
const script = (result as { output: { type: string; code: string }[] }).output.find(x => x.type === 'chunk')!.code;
type Fixture = { group: { slug: string; name: string }; loadError: null; requests: { id: string; name: string; email: string; priorDenials: never[]; details: never[] }[] };
const fixture: Fixture = { group: { slug: 'g', name: 'Group' }, loadError: null, requests: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Ada', email: 'ada@example.org', priorDenials: [], details: [] }] };

test('F6 R4: a copy-name button never overlaps Approve at a 390px viewport', async () => {
 const browser = await launchChromium();
 try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent('<!doctype html><html><body><main class="mx-auto w-full max-w-5xl px-4 py-8"></main></body></html>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: script });
  await page.evaluate("window.submits = []; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });");
  await page.evaluate(data => (window as any).start(data), fixture);
  const copy = (await page.getByRole('button', { name: 'Copy name', exact: true }).boundingBox())!;
  const approve = (await page.getByRole('button', { name: 'Approve', exact: true }).boundingBox())!;
  const width = Math.max(0, Math.min(copy.x + copy.width, approve.x + approve.width) - Math.max(copy.x, approve.x));
  const height = Math.max(0, Math.min(copy.y + copy.height, approve.y + approve.height) - Math.max(copy.y, approve.y));
  const point = { x: Math.max(copy.x, approve.x) + width / 2, y: Math.max(copy.y, approve.y) + height / 2 };
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent?.trim(), point);
  if (width * height > 0) await page.mouse.click(point.x, point.y);
  console.log(JSON.stringify({ copy, approve, overlap: { width, height }, point, hit, submits: await page.evaluate(() => (window as any).submits) }));
  assert.equal(width * height, 0, 'Copy name overlaps the Approve button');
 } finally { await browser.close(); }
});
