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
let failSync = false;
let current = GROUP;
let state: 'invited' | 'granted' | null = 'invited';
const synced: unknown[] = [];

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
		failureAction: () => ({ kind: 'wait', text: '' }),
		repoAccessOverview: async () => ({
			members: [
				{ id: ID, name: 'Ada', login: 'octocat', state: 'granted' },
				{ id: 'b', name: 'Bob', login: 'bob', state: null }
			],
			lastRun: {
				at: '2026-12-06T10:00:00.000Z',
				outcome: 'limited',
				detail: 'GitHub invite answered 403'
			}
		}),
		syncRepoAccess: async (o: unknown) => {
			synced.push(o);
      if (failSync) throw new Error('database write failed after revoke');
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
});

test('review: Sync now must not claim no changes after a partial sync failure', async () => {
  admin = true;
  failSync = true;
  const out = await page.actions.sync(event('/group/example/admin/repo-access'));
  assert.equal(out.status, 500);
  assert.doesNotMatch(out.data.error, /Nothing was changed/i);
});
