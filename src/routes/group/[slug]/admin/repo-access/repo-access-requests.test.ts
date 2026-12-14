import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { beforeEach, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHttpError } from '@sveltejs/kit';
import { compile } from 'svelte/compiler';
import { loadSkinDir, skinDir, skinModuleSource } from '../../../../../lib/skin/load';

// What F3 adds to the two pages: the request controls on the member's own
// GitHub card in each request state, the blocked sentence in place of Connect,
// and the admin page's mode, requests, denials, removal and blocks.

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
const ID = '00000000-0000-4000-8000-0000000000a1';
const ADA = { email: 'ada@example.org', subject: 'email:ada@example.org' };
const ADMIN = { email: 'admin@example.org', subject: 'email:admin@example.org' };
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
	githubLogin: 'octocat' as string | null
};
const DAY = 24 * 60 * 60 * 1000;

type Req = {
	state: 'requested' | 'approved' | 'denied';
	githubUserId: string;
	reason: string | null;
	decidedAt: string | null;
	retryAt: string | null;
};
let grant: 'invited' | 'granted' | null = null;
let req: Req | null = null;
let blocked = false;
let login: string | null = 'octocat';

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
		getGroupBySlug: async () => GROUP,
		resolveGroupAdmin: async (_g: unknown, u: { subject?: string } | null) =>
			u?.subject === ADMIN.subject,
		resolveGroupRole: async (_g: unknown, u: { subject?: string } | null) => (u?.subject === ADMIN.subject ? 'admin' : null)
	}
});
mock.module('$lib/server/members', {
	namedExports: {
		getMemberById: async () => ({ ...structuredClone(MEMBER), githubLogin: login }),
		canEditMember: (m: { identSubject: string }, u: { subject: string } | null, admin: boolean) =>
			admin || u?.subject === m.identSubject,
		resolveMember: async () => null
	}
});
mock.module('$lib/server/avatars', {
	namedExports: { avatarIdFor: async () => null, deleteAvatar: async () => {} }
});
mock.module('$lib/server/github-link-store', {
	namedExports: {
		memberGithubBlocked: async () => blocked,
		unlinkGithub: async () => true
	}
});
mock.module('$lib/server/repo-access', {
	namedExports: {
		REPO_ACCESS: { repo: 'example/skin', group: 'example', permission: 'pull' },
		grantStateFor: async () => grant,
		requestRepoSync: () => {},
		repoAccessOverview: async () => ({
			members: [
				{
					id: ID,
					name: 'Ada',
					login: 'octocat',
					state: 'granted',
					wanted: true,
					githubUserId: '1',
					requestId: 'req-ada'
				},
				{
					id: 'b',
					name: 'Bob',
					login: 'bob',
					state: 'invited',
					wanted: false,
					githubUserId: '2',
					requestId: null
				},
				{
					id: 'c',
					name: 'Cy',
					login: 'cy',
					state: null,
					wanted: false,
					unmanaged: true,
					githubUserId: '3',
					requestId: null
				}
			],
			lastRun: null
		}),
		failureAction: () => ({ kind: 'wait', text: '' }),
		syncRepoAccess: async () => null
	}
});
const now = Date.now();
mock.module('$lib/server/repo-access-requests', {
	namedExports: {
		BLOCKED_SENTENCE: "This GitHub account can't be linked here. Contact the site's admins.",
		accessRequestFor: async () => req,
		requestAccess: async () => ({ kind: 'requested' }),
		requestRateLimited: async () => false,
		withdrawRequest: async () => 'done',
		approveAccess: async () => 'done',
		denyAccess: async () => 'done',
		removeAccess: async () => 'done',
		setMode: async () => 'done',
		blockGithub: async () => 'done',
		unblockGithub: async () => 'done',
		repoAccessAdminView: async () => ({
			mode: 'confirmed',
			modeSetBy: null,
			requests: [
				{
					memberId: 'r1',
					requestId: 'req-r1',
					githubUserId: '101',
					ref: 'newbie',
					name: 'Newbie',
					login: 'fresh-account',
					githubCreatedAt: new Date(now - 3 * DAY - 1000).toISOString(),
					requestedAt: '2026-12-01T09:00:00.000Z'
				},
				{
					memberId: 'r2',
					requestId: 'req-r2',
					githubUserId: '102',
					ref: 'r2',
					name: 'Unread',
					login: 'unread',
					githubCreatedAt: null,
					requestedAt: '2026-12-02T09:00:00.000Z'
				}
			],
			denied: [
				{
					memberId: 'd1',
					requestId: 'req-d1',
					githubUserId: '103',
					ref: 'd1',
					name: 'Dee',
					login: 'dee',
					decidedAt: '2026-12-03T00:00:00.000Z',
					reason: 'not yet',
					relinked: false
				}
			],
			blocks: [
				{
					id: 'blk1',
					memberId: null,
					memberName: null,
					githubUserId: '666',
					login: 'spammer',
					reason: 'spam',
					blockedBy: 'email:admin@example.org',
					blockedAt: '2026-12-04T00:00:00.000Z'
				}
			],
			roster: [{ id: ID, name: 'Ada' }]
		})
	}
});

const source = (p: string) => pathToFileURL(resolve(p)).href;
const EDIT = 'src/routes/group/[slug]/members/[id]/edit';
const ADMIN_ROUTE = 'src/routes/group/[slug]/admin/repo-access';
const edit = await import(source(`${EDIT}/+page.server.ts`));
const page = await import(source(`${ADMIN_ROUTE}/+page.server.ts`));
const { render } = await import('svelte/server');
const { default: EditPage } = await import(source(`${EDIT}/+page.svelte`));
const { default: AdminPage } = await import(source(`${ADMIN_ROUTE}/+page.svelte`));

const event = (path: string, user = ADA) =>
	({
		params: { slug: GROUP.slug, id: ID },
		locals: { user, session: null, sessionId: 'sid' },
		url: new URL(`https://www.example.org${path}`),
		cookies: { get: () => undefined, set() {}, delete() {} },
		request: new Request(`https://www.example.org${path}`, { method: 'POST' })
	}) as never;

async function card(user = ADA): Promise<string> {
	const data = await edit.load(event(`/group/example/members/${ID}/edit`, user));
	return render(EditPage, { props: { data: { ...data, group: GROUP, user }, form: null } as never })
		.body;
}

beforeEach(() => {
	grant = null;
	req = null;
	blocked = false;
	login = 'octocat';
});

test('F3 R4: with no request the card offers the request and says what access means', async () => {
	const html = await card();
	assert.match(html, /action="\?\/requestRepoAccess"[\s\S]*Request access to example\/skin/);
	assert.match(html, /read access to example\/skin, enough to fork it and open\s+pull\s+requests/);
	assert.match(html, /visible to the repository(?:'|&#39;)s other\s+collaborators/);
	assert.match(html, /Reconnect/);
	assert.match(html, /\?\/disconnectGithub/);
});

test('F3 R4: requested shows Requested with Cancel request', async () => {
	req = { state: 'requested', githubUserId: '1', reason: null, decidedAt: null, retryAt: null };
	const html = await card();
	assert.match(html, /data-repo-request-state="requested">Requested/);
	assert.match(html, /action="\?\/cancelRepoAccess"[\s\S]*Cancel request/);
	assert.doesNotMatch(html, /requestRepoAccess/);
});

test('F3 R4: approved shows the invitation on its way, then F2 state, with Give up access', async () => {
	req = { state: 'approved', githubUserId: '1', reason: null, decidedAt: null, retryAt: null };
	let html = await card();
	assert.match(html, /Approved, invitation on its way/);
	assert.match(html, /action="\?\/giveUpRepoAccess"[\s\S]*Give up access/);
	grant = 'invited';
	html = await card();
	assert.match(html, /Invited<\/span> to/);
	assert.doesNotMatch(html, /invitation on its way/);
	grant = 'granted';
	html = await card();
	assert.match(html, /Collaborator<\/span> on/);
	assert.match(html, /Give up access/);
});

test('F3 R4: denied shows Not approved, the reason and the date, until the cooldown ends', async () => {
	const retry = new Date(now + 10 * DAY).toISOString();
	req = { state: 'denied', githubUserId: '1', reason: 'Too new', decidedAt: null, retryAt: retry };
	let html = await card();
	assert.match(html, /Not approved\.<\/span>[\s\S]{0,40}Too new/);
	assert.match(
		html,
		new RegExp(`request again on\\s*<time datetime="${retry}">${retry.slice(0, 10)}`)
	);
	assert.doesNotMatch(html, /requestRepoAccess/);
	req = { ...req, retryAt: new Date(now - DAY).toISOString() };
	html = await card();
	assert.match(html, /Request access to example\/skin/);
});

test('F3 R4 R6: an admin editing someone else sees no controls; a blocked member sees the sentence instead of Connect', async () => {
	req = { state: 'requested', githubUserId: '1', reason: null, decidedAt: null, retryAt: null };
	const asAdmin = await card(ADMIN as never);
	assert.doesNotMatch(asAdmin, /RepoAccess|Request access|Connect GitHub/);

	blocked = true;
	login = null;
	const html = await card();
	assert.match(
		html,
		/data-github-blocked[^>]*>[\s\S]{0,40}This GitHub account can(?:'|&#39;)t be linked here\. Contact the site(?:'|&#39;)s admins\./
	);
	assert.doesNotMatch(html, /Connect GitHub|github\/connect/);
	assert.doesNotMatch(html, /Request access/);
});

test('F3 R5 R6: the admin page shows the mode, the requests oldest first, removal and the blocks', async () => {
	const data = await page.load(event('/group/example/admin/repo-access', ADMIN as never));
	const html = render(AdminPage, { props: { data, form: null } as never }).body;
	assert.match(html, /data-mode="confirmed"[\s\S]*Mode: <span class="font-medium">confirmed/);
	assert.match(html, /name="mode" value="automatic"[\s\S]*Switch to automatic/);
	assert.match(
		html,
		/href="\.\.\/members\/newbie">Newbie<\/a>[\s\S]*href="https:\/\/github\.com\/fresh-account"[\s\S]*data-young="true"[\s\S]*created 3 days ago/
	);
	assert.match(html, /Newbie[\s\S]*Unread[\s\S]*unknown/);
	assert.match(
		html,
		/action="\?\/approve"[\s\S]*value="r1"[\s\S]*name="requestId" value="req-r1"[\s\S]*name="githubUserId" value="101"[\s\S]*action="\?\/deny"[\s\S]*name="requestId" value="req-r1"[\s\S]*name="githubUserId" value="101"[\s\S]*name="reason"/
	);
	assert.match(
		html,
		/data-denied[\s\S]*Dee[\s\S]*not yet[\s\S]*action="\?\/approve"[\s\S]*value="req-d1"/
	);
	assert.match(html, /Ada[\s\S]*Collaborator[\s\S]*action="\?\/remove"[\s\S]*Remove access/);
	assert.match(html, /Bob[\s\S]*Being removed/);
	// Ada (an approval and a grant) and Bob (a grant whose approval is gone);
	// Cy's access is not the sync's, so the row points at GitHub instead.
	assert.equal(html.match(/Remove access/g)?.length, 2);
	assert.match(html, /name="githubUserId" value="1"[\s\S]*name="requestId" value="req-ada"/);
	assert.match(html, /Cy[\s\S]*Not managed by sync[\s\S]*Manage on GitHub/);
	assert.match(html, /data-block-member[\s\S]*name="memberId"[\s\S]*Block member/);
	assert.match(html, /data-block-login[\s\S]*name="login"[\s\S]*Block GitHub account/);
	assert.match(
		html,
		/data-blocks[\s\S]*GitHub id 666[\s\S]*spammer[\s\S]*spam[\s\S]*email:admin@example.org[\s\S]*2026-12-04[\s\S]*action="\?\/unblock"/
	);
});

test('F3 R1 R2 R7: the docs describe the tables, the mode, requests, blocks and 2FA', async () => {
	const { readFileSync } = await import('node:fs');
	const doc = (p: string) =>
		readFileSync(new URL(`../../../../../../docs/${p}`, import.meta.url), 'utf8');
	const model = doc('data-model.md');
	for (const t of ['repo_access_request', 'github_block', 'repo_access_mode'])
		assert.match(model, new RegExp(`\`${t}\``), t);
	assert.match(model, /system:migration/);
	assert.match(
		doc('skin.md'),
		/repo_access_mode[\s\S]{0,400}wins|wins[\s\S]{0,400}repo_access_mode/
	);
	const features = doc('features.md');
	assert.match(features, /grants nothing on GitHub/);
	assert.match(features, /Require two-factor authentication/);
	for (const word of ['automatic', 'confirmed', '30 days', 'Remove access', 'Block', 'unlinks'])
		assert.match(features, new RegExp(word), word);
});

test('audit F3 R5: a young account shows its creation date as well as its age', async () => {
  const data = await page.load(event('/group/example/admin/repo-access', ADMIN as never));
  const html = render(AdminPage, { props: { data, form: null } as never }).body;
  const row = html.match(/data-request="r1"[\s\S]*?<\/tr>/)![0];
  assert.match(row, /created 3 days ago/);
  assert.match(row, new RegExp(data.requests[0].githubCreatedAt!.slice(0, 10)),
    'the account creation date is missing from its request row');
});

test('audit F3 R5: a grant without an approval still has a Remove access control', async () => {
  const data = await page.load(event('/group/example/admin/repo-access', ADMIN as never));
  const html = render(AdminPage, { props: { data, form: null } as never }).body;
  const row = html.match(/<tr[^>]*>\s*<td[^>]*>Bob<\/td>[\s\S]*?<\/tr>/)![0];
  assert.match(row, /Being removed/);
  assert.match(row, /Remove access/);
});

test('audit F3 R5: an older account shows its age as well as its creation date', async () => {
  const data = await page.load(event('/group/example/admin/repo-access', ADMIN as never));
  const createdAt = new Date(Date.now() - 45 * DAY - 1000).toISOString();
  data.requests[0].githubCreatedAt = createdAt;
  const html = render(AdminPage, { props: { data, form: null } as never }).body;
  const row = html.match(/data-request="r1"[\s\S]*?<\/tr>/)![0];
  const cell = row.match(/<td[^>]*data-young="false"[^>]*>([\s\S]*?)<\/td>/)![1];
  assert.ok(cell.includes(createdAt.slice(0, 10)), 'the account creation date is shown');
  assert.match(cell, /\b\d+\s+(?:days?|weeks?|months?|years?)\s+(?:ago|old)\b/, 'R5 requires the account age alongside its creation date');
});
