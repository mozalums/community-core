import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { beforeEach, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHttpError } from '@sveltejs/kit';
import { compile } from 'svelte/compiler';
import { loadSkinDir, skinDir, skinModuleSource } from '../../../../../lib/skin/load';

// What repo access shows: the member's own GitHub card says Invited (with the
// link to accept) or Collaborator, and the configured group's admin page lists
// linked members, the last run, and a Sync now that only a group admin can use.

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {} } };
register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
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
const OTHER = { id: 'o', slug: 'other', name: 'Other' };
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
	data: { name: 'Ada' },
	privateData: {},
	githubLogin: 'octocat'
};

let admin = false;
let current = GROUP;
let state: 'invited' | 'granted' | null = 'invited';
const synced: unknown[] = [];
const LIMITED = {
	at: '2026-12-06T10:00:00.000Z',
	outcome: 'limited',
	detail: 'GitHub invite answered 403'
};
let lastRun: { at: string; outcome: string; detail: string | null } = LIMITED;

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => {
			throw new Error('nothing here opens a pool');
		},
		query: async () => ({ rows: [], rowCount: 0 }),
		withTransaction: async () => {
			throw new Error('nothing here writes');
		}
	}
});
mock.module('$lib/server/redis', { namedExports: { redis: {} } });
mock.module('$lib/server/groups', {
	namedExports: {
		getGroupBySlug: async () => current,
		resolveGroupAdmin: async () => admin,
		resolveGroupRole: async () => (admin ? 'admin' : null)
	}
});
mock.module('$lib/server/members', {
	namedExports: {
		getMemberById: async () => structuredClone(MEMBER),
		canEditMember: () => true,
		resolveMember: async () => null
	}
});
mock.module('$lib/server/avatars', {
	namedExports: { avatarIdFor: async () => null, deleteAvatar: async () => {} }
});
mock.module('$lib/server/repo-access', {
	namedExports: {
		REPO_ACCESS: { repo: 'example/skin', group: 'example', permission: 'pull' },
		grantStateFor: async () => state,
		requestRepoSync: () => {},
		repoAccessOverview: async () => ({
			members: [
				{ id: ID, name: 'Ada', login: 'octocat', state: 'granted' },
				{ id: 'b', name: 'Bob', login: 'bob', state: null },
				{ id: 'c', name: 'Cy', login: 'cy', state: null, unmanaged: true }
			],
			lastRun
		}),
		failureAction: (d: string | null) => ({ kind: 'wait', text: `Do the one thing for: ${d}` }),
		syncRepoAccess: async (o: unknown) => {
			synced.push(o);
			return { outcome: 'ok', invited: [], accepted: [], revoked: [], detail: null };
		}
	}
});

const source = (p: string) => pathToFileURL(resolve(p)).href;
const EDIT = 'src/routes/group/[slug]/members/[id]/edit';
const ADMIN = 'src/routes/group/[slug]/admin';
const edit = await import(source(`${EDIT}/+page.server.ts`));
const page = await import(source(`${ADMIN}/repo-access/+page.server.ts`));
const layout = await import(source(`${ADMIN}/+layout.server.ts`));
const { render } = await import('svelte/server');
const { default: EditPage } = await import(source(`${EDIT}/+page.svelte`));
const { default: AdminPage } = await import(source(`${ADMIN}/repo-access/+page.svelte`));
const { default: AdminLayout } = await import(source(`${ADMIN}/+layout.svelte`));

const event = (path: string, user = ADA) =>
	({
		params: { slug: current.slug, id: ID },
		locals: { user, session: null, sessionId: 'sid' },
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

beforeEach(() => {
	admin = false;
	current = GROUP;
	state = 'invited';
	synced.length = 0;
	lastRun = LIMITED;
});

test('R6: the member’s GitHub card says Invited with the link to accept, then Collaborator', async () => {
	const data = await edit.load(event(`/group/example/members/${ID}/edit`));
	assert.deepEqual(data.github, {
		login: 'octocat',
		repo: { name: 'example/skin', state: 'invited' }
	});
	const html = render(EditPage, {
		props: { data: { ...data, group: GROUP, user: ADA }, form: null } as never
	}).body;
	assert.match(html, /Connected as <span class="font-mono">octocat<\/span>/);
	assert.match(html, /Invited<\/span> to/);
	assert.match(html, /href="https:\/\/github\.com\/example\/skin\/invitations"/);

	state = 'granted';
	const granted = await edit.load(event(`/group/example/members/${ID}/edit`));
	const shown = render(EditPage, {
		props: { data: { ...granted, group: GROUP, user: ADA }, form: null } as never
	}).body;
	assert.match(shown, /Collaborator<\/span> on/);
	assert.doesNotMatch(shown, /invitations"/);

	state = null;
	const none = await edit.load(event(`/group/example/members/${ID}/edit`));
	const plain = render(EditPage, {
		props: { data: { ...none, group: GROUP, user: ADA }, form: null } as never
	}).body;
	assert.doesNotMatch(plain, /data-repo-access/);
});

test('R6: a member of another group sees no repo state', async () => {
	current = OTHER;
	const data = await edit.load(event(`/group/other/members/${ID}/edit`));
	assert.deepEqual(data.github, { login: 'octocat' });
});

test('R6: the admin page lists linked members with their state and the last run, for group admins', async () => {
	admin = true;
	const data = await page.load(event('/group/example/admin/repo-access'));
	assert.equal(data.repo, 'example/skin');
	const html = render(AdminPage, { props: { data, form: null } as never }).body;
	assert.match(html, /Ada[\s\S]*octocat[\s\S]*Collaborator/);
	assert.match(html, /Bob[\s\S]*bob[\s\S]*Not invited yet/);
	assert.match(
		html,
		/Cy[\s\S]*cy[\s\S]*Not managed by sync[\s\S]*href="https:\/\/github\.com\/example\/skin\/settings\/access"/
	);
	assert.doesNotMatch(html, /data-sync-failed/);
	assert.match(html, /datetime="2026-12-06T10:00:00.000Z"/);
	assert.match(html, /limited/);
	assert.match(html, /action="\?\/sync"[\s\S]*Sync now/);

	const nav = render(AdminLayout, {
		props: {
			data: { group: GROUP, isGroupAdmin: true, repoAccess: true },
			children: () => ''
		} as never
	}).body;
	assert.match(nav, /admin\/repo-access/);
	assert.deepEqual(
		await layout.load({ parent: async () => ({ isGroupAdmin: true, group: GROUP }) } as never),
		{ repoAccess: true }
	);
	assert.deepEqual(
		await layout.load({ parent: async () => ({ isGroupAdmin: true, group: OTHER }) } as never),
		{ repoAccess: false }
	);
});

test('R6: Sync now runs one sync as the admin who pressed it, and refuses anyone else', async () => {
	assert.equal(
		await statusOf(() => page.actions.sync(event('/group/example/admin/repo-access'))),
		403
	);
	assert.equal(await statusOf(() => page.load(event('/group/example/admin/repo-access'))), 403);
	assert.equal(synced.length, 0);

	admin = true;
	const out = await page.actions.sync(event('/group/example/admin/repo-access'));
	assert.deepEqual(out, { message: 'Sync finished.' });
	assert.deepEqual(synced, [{ actor: { actorSubject: ADA.subject, actorEmail: ADA.email } }]);
});

test('R6: every other group’s repo access page is a 404, admin or not', async () => {
	admin = true;
	current = OTHER;
	assert.equal(await statusOf(() => page.load(event('/group/other/admin/repo-access'))), 404);
	assert.equal(
		await statusOf(() => page.actions.sync(event('/group/other/admin/repo-access'))),
		404
	);
	assert.equal(synced.length, 0);
});

test('R6: a failed last run shows a notice naming the one thing to do, until a run succeeds', async () => {
	admin = true;
	lastRun = {
		at: '2026-12-06T11:00:00.000Z',
		outcome: 'failed',
		detail: 'GitHub collaborators answered 401'
	};
	const data = await page.load(event('/group/example/admin/repo-access'));
	assert.deepEqual(data.failure, {
		kind: 'wait',
		text: 'Do the one thing for: GitHub collaborators answered 401'
	});
	const html = render(AdminPage, { props: { data, form: null } as never }).body;
	assert.match(html, /data-sync-failed[\s\S]*The last sync failed\.[\s\S]*Do the one thing for/);
	assert.match(html, /Reason: GitHub collaborators answered 401/);

	lastRun = { at: '2026-12-06T12:00:00.000Z', outcome: 'ok', detail: null };
	const after = await page.load(event('/group/example/admin/repo-access'));
	assert.equal(after.failure, null);
	assert.doesNotMatch(
		render(AdminPage, { props: { data: after, form: null } as never }).body,
		/data-sync-failed/
	);
});
