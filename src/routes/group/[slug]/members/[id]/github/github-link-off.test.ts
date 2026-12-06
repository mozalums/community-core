import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHttpError } from '@sveltejs/kit';
import { compile } from 'svelte/compiler';

// The default skin, which has no `github_link` block: every route the feature
// adds is a 404 for every method, the edit page renders no Connect control,
// and the profile marks nothing verified even where the row holds a login.

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;',
    '$app/forms': 'export const enhance = () => ({ destroy() {} });',
    '$app/navigation': 'export const goto = async () => {}; export const invalidateAll = async () => {};',
    '$app/stores': 'export const page = { subscribe(run) { run({ url: new URL("http://localhost/group/example/members/m1/edit"), params: {} }); return () => {}; } };'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }`)
);

registerHooks({
	load(url, context, nextLoad) {
		if (!url.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});

const GROUP = { id: 'g', slug: 'example', name: 'Example' };
const ID = '00000000-0000-4000-8000-0000000000a1';
const ADA = { email: 'ada@example.org', subject: 'email:ada@example.org' };
const MEMBER = {
	id: ID,
	groupId: GROUP.id,
	email: ADA.email,
	identSubject: ADA.subject,
	name: 'Ada',
	city: null,
	status: 'active',
	username: null,
	data: { name: 'Ada', links: [{ site: 'github', handle: 'octocat' }] },
	privateData: {},
	// A login linked before the skin dropped the block.
	githubLogin: 'octocat'
};
const statements: string[] = [];

mock.module('$lib/server/postgres', {
	namedExports: {
		query: async (text: string) => {
			statements.push(text);
			return { rows: [], rowCount: 0 };
		},
		withTransaction: async () => {
			throw new Error('nothing writes with the feature off');
		}
	}
});
mock.module('$lib/server/redis', { namedExports: { redis: {} } });
mock.module('$lib/server/groups', {
	namedExports: { getGroupBySlug: async () => GROUP, resolveGroupAdmin: async () => false }
});
mock.module('$lib/server/members', {
	namedExports: { getMemberById: async () => structuredClone(MEMBER), canEditMember: () => true }
});
mock.module('$lib/server/avatars', {
	namedExports: { avatarIdFor: async () => null, deleteAvatar: async () => {} }
});
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });

const source = (p: string) => pathToFileURL(resolve(p)).href;
const DIR = 'src/routes/group/[slug]/members/[id]';
const { GITHUB_LINK_ENABLED } = await import(source('src/lib/server/github-link.ts'));
const connect = await import(source(`${DIR}/github/connect/+page.server.ts`));
const callback = await import(source(`${DIR}/github/callback/+page.server.ts`));
const edit = await import(source(`${DIR}/edit/+page.server.ts`));
const profile = await import(source(`${DIR}/+page.server.ts`));
const { handle } = await import(source('src/hooks.server.ts'));
const { with_request_store } = await import(
	source('node_modules/@sveltejs/kit/src/exports/internal/server.js')
);
const { render } = await import('svelte/server');
const { default: EditPage } = await import(source(`${DIR}/edit/+page.svelte`));
const { default: ProfilePage } = await import(source(`${DIR}/+page.svelte`));

const event = (path: string) =>
	({
		params: { slug: GROUP.slug, id: ID },
		locals: { user: ADA, session: null, sessionId: 'sid' },
		url: new URL(`https://www.example.org${path}`),
		cookies: { get: () => undefined, set() {}, delete() {} },
		request: new Request(`https://www.example.org${path}`, { method: 'POST' })
	}) as never;

async function statusOf(run: () => Promise<unknown>): Promise<number | string> {
	try {
		await run();
		return 'answered';
	} catch (e) {
		return isHttpError(e) ? e.status : String(e);
	}
}

test('R1: with no github_link block the feature reads off', () => {
	assert.equal(GITHUB_LINK_ENABLED, false);
});

test('R1: with no github_link block every handler the feature adds is a 404', async () => {
	const at = `/group/example/members/${ID}/github`;
	assert.equal(await statusOf(() => connect.load(event(`${at}/connect`))), 404);
	assert.equal(await statusOf(() => connect.actions.default(event(`${at}/connect`))), 404);
	assert.equal(await statusOf(() => callback.load(event(`${at}/callback?code=c&state=s`))), 404);
	const disconnect = () =>
		edit.actions.disconnectGithub(event(`/group/example/members/${ID}/edit`));
	assert.equal(await statusOf(disconnect), 404);
});

test('R1: with no github_link block both routes are a 404 through the hooks for every method and URL form', async () => {
	const state = { tracing: { record_span: ({ fn }: { fn: (s: object) => unknown }) => fn({}) } };
	for (const [route, leaf] of [
		['/group/[slug]/members/[id]/github/connect', 'connect'],
		['/group/[slug]/members/[id]/github/callback', 'callback']
	]) {
		for (const prefix of ['', '/group/example']) {
			for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
				const path = `${prefix}/members/${ID}/github/${leaf}`;
				const e = event(path) as unknown as Record<string, unknown>;
				e.request = new Request(`https://www.example.org${path}`, { method });
				e.locals = {};
				e.route = { id: route };
				e.cookies = { get: () => undefined, set() {}, delete() {} };
				let reached = false;
				const res: Response = await with_request_store({ event: e, state } as never, () =>
					handle({
						event: e,
						resolve: () => {
							reached = true;
							return new Response('reached');
						}
					} as never)
				);
				assert.equal(res.status, 404, `${method} ${path}`);
				assert.ok(!reached, `${method} ${path} reached the route`);
			}
		}
	}
});

test('R1: with no github_link block the edit page renders no Connect control', async () => {
	const data = await edit.load(event(`/group/example/members/${ID}/edit`));
	assert.equal(data.github, null);
	const html = render(EditPage, {
		props: { data: { ...data, group: GROUP, user: ADA }, form: null } as never
	}).body;
	assert.match(html, /Delete profile/, 'the edit page did not render');
	assert.doesNotMatch(html, /github\/connect|Connect GitHub|disconnectGithub/);

	// The same template with the card's data present, so the assertion above is about the switch.
	const shown = render(EditPage, {
		props: {
			data: { ...data, github: { login: null }, group: GROUP, user: ADA },
			form: null
		} as never
	}).body;
	assert.match(shown, /Connect GitHub/);
	assert.match(shown, /Not connected\./);
	assert.match(shown, new RegExp(`action="/group/example/members/${ID}/github/connect"`));
	const linked = render(EditPage, {
		props: {
			data: { ...data, github: { login: 'octocat' }, group: GROUP, user: ADA },
			form: null
		} as never
	}).body;
	assert.match(linked, /Connected as <span class="font-mono">octocat<\/span>/);
	assert.match(linked, /action="\?\/disconnectGithub"[\s\S]*Disconnect/);
});

test('R1 R6: with no github_link block the profile marks no link verified', async () => {
	const data = await profile.load({
		params: { slug: GROUP.slug, id: ID },
		locals: { user: null },
		parent: async () => ({ isGroupAdmin: false }),
		url: new URL(`https://www.example.org/group/example/members/${ID}`)
	} as never);
	const html = render(ProfilePage, {
		props: { data: { ...data, group: GROUP, canEdit: false } } as never
	}).body;
	assert.match(html, /href="https:\/\/github\.com\/octocat"/);
	assert.doesNotMatch(html, /verified/i);
});
