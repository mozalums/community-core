import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compile } from 'svelte/compiler';
import { launchChromium } from '../../../scripts/chromium';

const GROUP = { id: '00000000-0000-4000-8000-000000000001', slug: 'example', name: 'Example' };
const ID = '00000000-0000-4000-8000-0000000000aa';
const USER = { id: 'u', email: 'ada@example.org', subject: 'oidc:ada', name: 'Ada', image: '' };
const MEMBER = { id: ID, groupId: GROUP.id, email: USER.email, identSubject: USER.subject,
  name: 'Ada', city: 'Paris', status: 'active', data: { name: 'Ada', city: 'Paris', country: 'France' }, privateData: {} };
const parisTexas = { id: 4717560, name: 'Paris', countryCode: 'US', countryName: 'United States', admin1Name: 'Texas', population: 25000 };
const parisFrance = { ...parisTexas, id: 2988507, countryCode: 'FR', countryName: 'France', admin1Name: 'Île-de-France', population: 2000000 };
const db = {
  async query(text: string, values: unknown[] = []) {
    if (text.includes('FROM geo_place p WHERE p.id =')) return { rows: [values[0] === 4717560 ? parisTexas : parisFrance], rowCount: 1 };
    if (text.includes('FROM geo_place p')) return { rows: [parisFrance, parisTexas], rowCount: 2 };
    if (text.includes('FROM member')) return { rows: [{ ...MEMBER, email: USER.email, ident_subject: USER.subject, private_data: {}, place_id: 2988507 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  }
};
mock.module('$lib/server/postgres', { namedExports: { query: db.query, withTransaction: (fn: any) => fn(db) } });
mock.module('$lib/server/groups', { namedExports: { getGroupBySlug: async () => GROUP, resolveGroupAdmin: async () => false } });
mock.module('$lib/server/members', { namedExports: { getMemberById: async () => MEMBER, canEditMember: () => true } });
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/avatars', { namedExports: { avatarIdFor: async () => null, deleteAvatar: async () => {} } });
mock.module('$lib/server/session-store', { namedExports: { deleteSession: async () => {}, deleteUserSessions: async () => {}, SESSION_COOKIE_NAME: 'sid', SESSION_COOKIE_OPTIONS: {} } });
mock.module('$lib/server/log', { namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } } });
const { actions } = await import('../../routes/group/[slug]/members/[id]/edit/+page.server');
const { readEditFields } = await import('../server/member-edit');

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
    stdin: { contents: "import { mount, flushSync } from 'svelte'; import Page from './src/routes/group/[slug]/members/[id]/edit/+page.svelte'; mount(Page, { target: document.body, props: window.fixture }); flushSync();", resolveDir: root },
    bundle: true, write: false, format: 'iife', platform: 'browser', conditions: ['browser'],
    plugins: [{ name: 'svelte', setup(b: any) {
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

test('review R5: the error form preserves a picked place when another field fails', async () => {
  const url = new URL(`https://example.test/group/example/members/${ID}/edit`);
  const body = new FormData();
  for (const [k,v] of Object.entries({ city: 'Paris, Texas, United States', 'city:place': '4717560', profile_username: '!' })) body.set(k,v);
  const failure = await actions.save!({request:new Request(url,{method:'POST',body}), params:{slug:'example',id:ID},locals:{user:USER},url} as never) as any;
  assert.equal(failure.status,400);
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const data = { id:ID, ref:ID, group:GROUP, editName:'Ada', fields:readEditFields(MEMBER as never),
      place:{field:'city',current:{id:2988507,label:'Paris, Île-de-France, France'},unmatched:false},
      affiliations:{options:[],checks:{},other:'',publicProfile:false,asked:false,hasOther:false,hasPublicProfile:false} };
    await page.goto('about:blank');
    await page.evaluate(props => (window as any).fixture=props, {data,form:failure.data});
    await page.addScriptTag({content:await bundle()});
    const posted = await page.locator('form[action="?/save"]').evaluate((el:HTMLFormElement)=>Object.fromEntries(new FormData(el)));
    assert.equal(posted['city:place'],'4717560',JSON.stringify(posted));
  } finally { await browser.close(); }
});
