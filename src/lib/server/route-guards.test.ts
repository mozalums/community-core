import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { register } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { test, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isHttpError, isRedirect } from '@sveltejs/kit';

// The property under test: no mutation under a layout-gated subtree commits for
// a caller the layout would have turned away. Actions are discovered from the
// route tree, not listed, so an admin action added next week is covered the day
// it lands rather than the day someone remembers to extend this file.
//
// The subject is what `mintEmailSession` hands out to anyone who can receive
// mail: a valid session, no membership, no admin grant. Pre-fix, every one of
// these calls returns 200 and lands its side effect.

const ROUTES = new URL('../../routes/', import.meta.url);
const ADMIN_ROUTES = new URL('group/[slug]/admin/', ROUTES);
const STAR_ENDPOINT = new URL('group/[slug]/members/[id]/star/+server.ts', ROUTES);
// Discovery below reads +page.server.ts actions only; a +server.ts endpoint
// under admin/ is invisible to it and has to be listed here by hand.
const EXPORT_ENDPOINT = new URL('group/[slug]/admin/export/+server.ts', ROUTES);

const GROUP = {
	id: '00000000-0000-4000-8000-000000000001',
	slug: 'testgroup',
	name: 'Test Group',
	landingMd: '# before',
	status: 'active'
};

const OUTSIDER = {
	id: 'u-outsider',
	subject: 'email:outsider@example.com',
	email: 'outsider@example.com',
	name: 'Outsider',
	image: ''
};

const MEMBER = {
	id: '00000000-0000-4000-8000-0000000000aa',
	email: 'member@example.com',
	name: 'A Member',
	identSubject: 'email:member@example.com',
	city: null,
	data: {}
};

// Every write the admin actions and the star endpoint can perform. A guard
// that runs late still fires one of these, so "none of them was called" is the
// assertion that the side effect did not land: no access_request decision or
// member row (approveRequest, denyRequest), no landing_md change
// (updateLandingMd), no group_admin row added or removed (grantGroupAdmin,
// revokeGroupAdmin).
const writes = {
	approveAndNotify: mock.fn(async () => ({ email: 'outsider@example.com', memberId: 'm-1' })),
	denyAndRevoke: mock.fn(async () => ({ email: 'outsider@example.com' })),
	updateLandingMd: mock.fn(async () => {}),
	updateShowcaseSettings: mock.fn(async () => ({
		showcaseEnabled: true,
		showcaseMax: null,
		showcaseRandom: false
	})),
	updateNearbySettings: mock.fn(async () => ({
		nearbyEnabled: true,
		nearbyScaled: false,
		nearbyKm: 50,
		nearbyTier1Pop: 50000,
		nearbyTier1Km: 15,
		nearbyTier2Pop: 500000,
		nearbyTier2Km: 30,
		nearbyTier3Km: 60
	})),
	grantGroupAdmin: mock.fn(async () => true),
	revokeGroupAdmin: mock.fn(async () => ({
		subject: 'email:outsider@example.com',
		email: null,
		role: 'moderator'
	})),
	changeGroupAdminRole: mock.fn(async () => ({
		subject: 'email:outsider@example.com',
		email: null,
		from: 'admin'
	})),
	deleteUserSessions: mock.fn(async () => 0),
	sendMembershipApprovedEmail: mock.fn(async () => {}),
	addStar: mock.fn(async () => {}),
	removeStar: mock.fn(async () => {}),
	auditIn: mock.fn(async (_c: unknown, _e: unknown) => {}),
	audit: mock.fn(async (_e: unknown) => {}),
	previewImport: mock.fn(async () => ({
		ok: true,
		planId: '00000000-0000-4000-8000-0000000000cc',
		digest: 'a'.repeat(64),
		gate: null,
		warnings: [],
		diff: {
			mode: 'merge',
			rows: 1,
			active: 1,
			unchanged: 1,
			added: [],
			changed: [],
			removed: [],
			refused: []
		}
	})),
	applyImportPlan: mock.fn(async () => ({
		ok: true,
		runId: '00000000-0000-4000-8000-0000000000c1',
		added: 0,
		changed: 0,
		removed: 0
	})),
	syncRepoAccess: mock.fn(async () => ({
		outcome: 'ok',
		invited: [],
		accepted: [],
		revoked: [],
		detail: null
	})),
	approveAccess: mock.fn(async () => 'done'),
	denyAccess: mock.fn(async () => 'done'),
	removeAccess: mock.fn(async () => 'done'),
	setMode: mock.fn(async () => 'done'),
	blockGithub: mock.fn(async () => 'done'),
	unblockGithub: mock.fn(async () => 'done'),
	createApiToken: mock.fn(async () => ({
		token: { id: '00000000-0000-4000-8000-0000000000bb', name: 'bot' },
		plaintext: 'cc_00000000-0000-4000-8000-0000000000bb_' + 'A'.repeat(43)
	})),
	revokeApiToken: mock.fn(async () => ({ id: '00000000-0000-4000-8000-0000000000bb', name: 'bot' }))
};

// Flipped per test: the only difference between the reject and the allow case.
let admin = false;
// A moderator holds a group_admin row with role 'moderator': not an admin, but
// a role. Only the role matrix at the end of this file sets it.
let moderator = false;

mock.module('$lib/server/groups', {
	namedExports: {
		getGroupBySlug: async () => GROUP,
		resolveGroupAdmin: async () => admin,
		resolveGroupRole: async () => (admin ? 'admin' : moderator ? 'moderator' : null),
		updateLandingMd: writes.updateLandingMd,
		updateShowcaseSettings: writes.updateShowcaseSettings,
		updateNearbySettings: writes.updateNearbySettings,
		listGroupAdmins: async () => [],
		grantGroupAdmin: writes.grantGroupAdmin,
		revokeGroupAdmin: writes.revokeGroupAdmin,
		changeGroupAdminRole: writes.changeGroupAdminRole,
		findGroupAdminGrant: async () => null,
		grantEmail: (g: { email: string | null }) => g.email,
		isGroupRole: (v: unknown) => v === 'admin' || v === 'moderator',
		adminSubjectFor: (e: string) => `email:${e.trim().toLowerCase()}`,
		lockAdminChange: async () => admin
	}
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/members', {
	namedExports: {
		// MEMBER's own subject resolves to MEMBER, so a plain member is a caller
		// the directory lets in and the admin gate still has to refuse.
		resolveMember: async (_g: string, email: string, subject: string) => ({
			member:
				subject === MEMBER.identSubject
					? MEMBER
					: email === GRANTEE
						? { ...MEMBER, email: GRANTEE, identSubject: null }
						: null,
			firstLogin: false
		}),
		getMemberById: async () => MEMBER,
		// The admin overview's load reads it. Loads are not what these tests
		// guard, but the module has to resolve for the actions to be importable.
		countMembers: async () => 0,
		countPublicMembers: async () => 0
	}
});
// Repo access configured for this group, so its Sync now action is reachable;
// a sync is a write, since it invites and revokes collaborators.
mock.module('$lib/server/repo-access', {
	namedExports: {
		REPO_ACCESS: { repo: 'example/skin', group: GROUP.slug, permission: 'pull' },
		syncRepoAccess: writes.syncRepoAccess,
		requestRepoSync: () => {},
		startRepoAccessSync: () => {},
		grantStateFor: async () => null,
		repoAccessOverview: async () => ({ members: [], lastRun: null }),
		failureAction: () => ({ kind: 'wait', text: '' })
	}
});

// The request decisions, mode and blocks: each changes who the sync wants.
mock.module('$lib/server/repo-access-requests', {
	namedExports: {
		approveAccess: writes.approveAccess,
		denyAccess: writes.denyAccess,
		removeAccess: writes.removeAccess,
		setMode: writes.setMode,
		blockGithub: writes.blockGithub,
		unblockGithub: writes.unblockGithub,
		repoAccessAdminView: async () => ({
			mode: 'confirmed',
			modeSetBy: null,
			requests: [],
			denied: [],
			blocks: [],
			roster: []
		})
	}
});

mock.module('$lib/server/requests', {
	namedExports: {
		listRequests: async () => [],
		approveAndNotify: writes.approveAndNotify,
		denyAndRevoke: writes.denyAndRevoke
	}
});
// Minting and revoking a token each create or end a credential.
mock.module('$lib/server/api-tokens', {
	namedExports: {
		API_TOKEN_NAME_MAX: 100,
		isApiTokenLevel: (v: unknown) => v === 'read' || v === 'read-write',
		listApiTokens: async () => [],
		createApiToken: writes.createApiToken,
		revokeApiToken: writes.revokeApiToken
	}
});
mock.module('$lib/server/email', {
	namedExports: { sendMembershipApprovedEmail: writes.sendMembershipApprovedEmail }
});
// The matrix at the end of this file sends each caller through the real auth
// hook, which reads the session cookie here: a known cookie value is that
// caller's session, anything else is no session at all.
const sessions = new Map<string, { user: unknown; expiresAt: number }>();
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteUserSessions: writes.deleteUserSessions,
		getSession: async (id: string) => sessions.get(id) ?? null,
		SESSION_COOKIE_NAME: 'community_session',
		SESSION_COOKIE_OPTIONS: { path: '/', httpOnly: true, sameSite: 'lax', secure: false },
		APEX_SESSION_COOKIE_NAME: null,
		APEX_COOKIE_OPTIONS: { domain: 'example.com', path: '/' },
		RETIRED_COOKIE_NAMES: []
	}
});
mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
mock.module('$lib/server/redis', { namedExports: { redis: {} } });
// The roster import's preview stores a plan and its apply writes members; both
// are the side effects an outsider must not reach.
mock.module('$lib/server/member-import', {
	namedExports: {
		previewImport: writes.previewImport,
		applyImportPlan: writes.applyImportPlan
	}
});
mock.module('$lib/server/stars', {
	namedExports: { addStar: writes.addStar, removeStar: writes.removeStar }
});
// Reads, kept apart from `writes` so the refusal cases can also assert that a
// refused caller never reached the database at all.
const reads = {
	query: mock.fn(async (..._a: unknown[]) => ({ rows: [], rowCount: 0 })),
	withTransaction: mock.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(txClient))
};
const txClient = { query: reads.query };
mock.module('$lib/server/postgres', {
	namedExports: {
		query: reads.query,
		withTransaction: reads.withTransaction
	}
});
// An audit row is a side effect too: a refused caller must not leave one.
mock.module('$lib/server/audit', {
	namedExports: {
		auditIn: writes.auditIn,
		audit: writes.audit,
		startAuditPruner: () => {},
		actorOf: () => ({ actorSubject: null, actorEmail: null })
	}
});

function resetWrites(): void {
	for (const spy of [...Object.values(writes), ...Object.values(reads)]) spy.mock.resetCalls();
}

function writeCount(): number {
	return Object.values(writes).reduce((n, spy) => n + spy.mock.callCount(), 0);
}

// A POST that carries every field the actions read, so the guard is the only
// thing that can stop them: a missing field would fail(400) first and the
// "nothing was written" assertion would pass for the wrong reason. Approve and
// deny look the request up by `id`, so without it the allow case writes nothing.
const PLAIN_MEMBER = {
	id: 'u-member',
	subject: MEMBER.identSubject,
	email: MEMBER.email,
	name: MEMBER.name,
	image: ''
};

// The address the Admin access grant names: an active member, since a grant to
// anyone else is refused before it writes.
const GRANTEE = 'grantee@example.com';

function form(): FormData {
	const body = new FormData();
	body.set('id', '00000000-0000-4000-8000-0000000000bb');
	body.set('email', GRANTEE);
	body.set('md', '# defaced');
	body.set('subject', 'email:outsider@example.com');
	body.set('role', 'moderator');
	body.set('file', new File(['Email\r\noutsider@example.com\r\n'], 'roster.csv'));
	body.set('plan', '00000000-0000-4000-8000-0000000000cc');
	body.set('digest', 'a'.repeat(64));
	body.set('memberId', '00000000-0000-4000-8000-0000000000dd');
	body.set('blockId', '00000000-0000-4000-8000-0000000000ee');
	body.set('mode', 'automatic');
	body.set('requestId', '00000000-0000-4000-8000-0000000000ff');
	body.set('githubUserId', '4242');
	body.set('name', 'bot');
	body.set('level', 'read-write');
	for (const [k, v] of Object.entries({
		km: '50',
		tier1_pop: '50000',
		tier1_km: '15',
		tier2_pop: '500000',
		tier2_km: '30',
		tier3_km: '60',
		city: 'Springfield'
	}))
		body.set(k, v);
	return body;
}

function post(user: typeof OUTSIDER | null) {
	const body = form();
	const url = new URL(`http://localhost/group/${GROUP.slug}/admin`);
	return {
		params: { slug: GROUP.slug, id: MEMBER.id },
		locals: { sessionId: 's-1', session: null, user },
		url,
		request: new Request(url, { method: 'POST', body })
	};
}

function is403(e: unknown): boolean {
	return (e as { status?: number }).status === 403;
}

type Handler = (event: ReturnType<typeof post>) => Promise<unknown>;

// Actions that compute an answer and write nothing, for an admin as for anyone.
const READ_ONLY = new Set(['group/[slug]/admin/location ?/preview']);

const handlers: { name: string; run: Handler }[] = [];
const loads: { name: string; run: Handler }[] = [];

for (const entry of readdirSync(ADMIN_ROUTES, { recursive: true, withFileTypes: true })) {
	if (entry.name !== '+page.server.ts') continue;
	const file = pathToFileURL(`${entry.parentPath}/${entry.name}`);
	const routeId = decodeURIComponent(file.href.slice(ROUTES.href.length)).replace(
		'/+page.server.ts',
		''
	);
	const mod = await import(file.href);
	for (const [action, run] of Object.entries(mod.actions ?? {})) {
		handlers.push({ name: `${routeId} ?/${action}`, run: run as Handler });
	}
	if (mod.load) loads.push({ name: `${routeId} load`, run: mod.load as Handler });
}

// The admin-access mutations are named, not just counted: they decide who
// passes every other guard in this file.
for (const name of [
	'group/[slug]/admin/access ?/grant',
	'group/[slug]/admin/access ?/setRole',
	'group/[slug]/admin/access ?/revoke',
	'group/[slug]/admin/requests ?/approve',
	'group/[slug]/admin/requests ?/deny',
	'group/[slug]/admin/import ?/preview',
	'group/[slug]/admin/import ?/apply',
	'group/[slug]/admin/api-tokens ?/create',
	'group/[slug]/admin/api-tokens ?/revoke'
]) {
	assert.ok(
		handlers.some((h) => h.name === name),
		`${name} was not discovered`
	);
}

assert.ok(
	handlers.length >= 4,
	`expected the admin actions to be discovered, got ${handlers.length}`
);

const star = await import(STAR_ENDPOINT.href);
handlers.push({ name: 'group/[slug]/members/[id]/star POST', run: star.POST });
handlers.push({ name: 'group/[slug]/members/[id]/star DELETE', run: star.DELETE });

// A read, so what it must not leave behind for an outsider is the file and the
// private-export audit row. ?private=1 is the variant that writes one, which is
// what lets the allow case below prove the guard let an admin through.
const roster = await import(EXPORT_ENDPOINT.href);
handlers.push({
	name: 'group/[slug]/admin/export GET ?private=1',
	run: (event) => {
		const url = new URL(event.url);
		url.pathname += '/export';
		url.searchParams.set('private', '1');
		return roster.GET({ ...event, url, request: new Request(url) });
	}
});

for (const { name, run } of handlers) {
	test(`${name} refuses a signed-in outsider and writes nothing`, async () => {
		admin = false;
		resetWrites();
		await assert.rejects(() => run(post(OUTSIDER)), is403);
		assert.equal(writeCount(), 0, 'a side effect landed for a caller that was refused');
	});

	// Without this the suite would still pass if the guard refused everyone, and
	// a guard that refuses admins is not a guard, it is an outage. An action
	// that only reads proves the same by reaching the database.
	test(`${name} still writes for a group admin`, async () => {
		admin = true;
		resetWrites();
		await run(post({ ...OUTSIDER, subject: 'email:admin@example.com' }));
		if (READ_ONLY.has(name)) {
			assert.ok(reads.query.mock.callCount() > 0, 'the allowed read never reached the database');
			assert.equal(writeCount(), 0, 'a read-only action wrote');
			return;
		}
		assert.ok(writeCount() > 0, 'the allowed path performed no write — the test proves nothing');
	});
}

// R1 of the export: the whole roster in one request is for admins, so neither
// a stranger with a session nor a member the directory lets in gets a byte of
// it, an audit row, or a query run on their behalf.
test('admin export: an outsider and a plain member get nothing', async () => {
	const { requireDirectoryAccess } = await import('$lib/server/route-guards');
	const run = handlers.find((h) => h.name === 'group/[slug]/admin/export GET ?private=1')!.run;
	admin = false;

	const member = await requireDirectoryAccess({ slug: GROUP.slug }, post(PLAIN_MEMBER).locals);
	assert.equal(member.user.subject, MEMBER.identSubject, 'the plain member must resolve as one');

	for (const user of [OUTSIDER, PLAIN_MEMBER]) {
		resetWrites();
		await assert.rejects(() => run(post(user)), is403, `${user.subject} was not refused`);
		assert.equal(writeCount(), 0, `${user.subject} left a side effect`);
		assert.equal(reads.withTransaction.mock.callCount(), 0, `${user.subject} opened the read`);
		assert.equal(reads.query.mock.callCount(), 0, `${user.subject} ran a query`);
	}

	admin = true;
	resetWrites();
	const res = (await run(post({ ...OUTSIDER, subject: 'email:admin@example.com' }))) as Response;
	assert.equal(res.status, 200);
	assert.ok(reads.query.mock.callCount() > 0, 'the admin path never read the roster');
	assert.equal(writes.auditIn.mock.callCount(), 1, 'the private export wrote no audit row');
});

// F10: every admin page, its data load, every admin action and the export, as
// each of the four callers, sent the way a browser sends them: through the
// app's own hook sequence (session cookie, origin check, the guest login
// redirect), then SvelteKit's own server-load and form-action dispatch. Each
// case asserts the exact status a browser gets, so an admitted request that
// answers 500, 400 or 409 fails here as surely as a refused one that answers
// 200. The Svelte render does not run, so a full page's status is the one its
// server loads decide: the first node that throws, as SvelteKit's render does.
type Caller = 'admin' | 'moderator' | 'member' | 'guest';
const CALLERS: Record<
	Caller,
	{ user: typeof OUTSIDER | null; admin: boolean; moderator: boolean; cookie: string | null }
> = {
	admin: {
		user: { ...OUTSIDER, subject: 'email:admin@example.com' },
		admin: true,
		moderator: false,
		cookie: 'sid-admin'
	},
	moderator: {
		user: { ...OUTSIDER, subject: 'email:mod@example.com' },
		admin: false,
		moderator: true,
		cookie: 'sid-moderator'
	},
	member: { user: PLAIN_MEMBER, admin: false, moderator: false, cookie: 'sid-member' },
	guest: { user: null, admin: false, moderator: false, cookie: null }
};
for (const c of Object.values(CALLERS)) {
	if (c.cookie) sessions.set(c.cookie, { user: c.user, expiresAt: Date.now() + 3_600_000 });
}
const MODERATOR_REACHES = new Set([
	'group/[slug]/admin/requests load',
	'group/[slug]/admin/requests ?/approve',
	'group/[slug]/admin/requests ?/deny'
]);

// The hook reads these through `$env/dynamic/*` and `$app/environment`, which
// only Vite resolves.
process.env.ORIGIN = 'http://localhost';
delete process.env.SITE_GATE;
// Vite defines this at build time; SvelteKit's dispatch reads it as a global.
Object.assign(globalThis, { __SVELTEKIT_SERVER_TRACING_ENABLED__: false });
register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }
`),
	import.meta.url
);
const fromKit = (file: string) =>
	import(pathToFileURL(resolvePath(`node_modules/@sveltejs/kit/src/${file}`)).href);
// The hook reads the skin as `$skin/skin.yaml`, which only Vite or the skin
// loader resolves. `pnpm test` registers that loader already; a child run that
// names this file alone does not, and a second registration answers the same
// file.
await import('$lib/skin/register-node');
const { handle } = await import(pathToFileURL(resolvePath('src/hooks.server.ts')).href);
const { with_request_store } = await fromKit('exports/internal/server.js');
const { render_data, redirect_json_response } = await fromKit('runtime/server/data/index.js');
const { handle_action_json_request, action_json_redirect } = await fromKit(
	'runtime/server/page/actions.js'
);

// handleError runs only for an error that is not an HttpError: every one is a
// failure of the case that raised it.
const unexpected: unknown[] = [];
const KIT_OPTIONS = {
	hooks: {
		handleError: ({ error }: { error: unknown }) => {
			unexpected.push(error);
			return { message: 'Internal Error' };
		},
		transport: {}
	}
};
// Every admin page sits under these three layouts; the page is node 3.
const LAYOUTS = await Promise.all(
	[
		'+layout.server.ts',
		'group/[slug]/+layout.server.ts',
		'group/[slug]/admin/+layout.server.ts'
	].map((file) => import(new URL(file, ROUTES).href))
);

// page: a full GET, every server load. data: a client navigation's leaf-only
// `__data.json`, which skips the layouts. action: an enhanced form POST.
// form: the same POST without JavaScript. endpoint: a +server.ts GET.
type Kind = 'page' | 'data' | 'action' | 'form' | 'endpoint';
type Target = {
	routeId: string;
	path: string;
	search?: string;
	load?: Handler;
	actions?: Record<string, Handler>;
	endpoint?: Handler;
};

async function dispatch(event: never, state: unknown, t: Target, kind: Kind): Promise<Response> {
	if (kind === 'endpoint') {
		try {
			return (await t.endpoint!(event)) as Response;
		} catch (e) {
			if (isHttpError(e)) return new Response(JSON.stringify(e.body), { status: e.status });
			throw e;
		}
	}
	if (kind === 'action') return handle_action_json_request(event, state, KIT_OPTIONS, t);
	assert.ok(kind !== 'form', 'a no-JS form POST reached dispatch; only guests send one here');
	const nodes = [...LAYOUTS, { load: t.load }].map((server) => async () => ({ server }));
	const res: Response = await render_data(
		event,
		state,
		{ page: { layouts: [0, 1, 2], leaf: 3 } },
		KIT_OPTIONS,
		{ _: { nodes } },
		{},
		kind === 'data' ? [false, false, false, true] : undefined,
		'never'
	);
	if (kind === 'data' || res.status !== 200) return res;
	const body = await res.json();
	if (body.type === 'redirect') {
		return new Response(null, { status: 303, headers: { location: body.location } });
	}
	const failed = body.nodes.find((n: { type?: string } | null) => n?.type === 'error');
	return new Response(null, { status: failed ? (failed.status ?? 500) : 200 });
}

async function send(t: Target, kind: Kind, caller: Caller): Promise<Response> {
	const c = CALLERS[caller];
	const url = new URL(t.path + (t.search ?? ''), 'http://localhost');
	const post = kind === 'action' || kind === 'form';
	const headers = new Headers(post ? { origin: 'http://localhost' } : {});
	if (kind === 'action') headers.set('accept', 'application/json');
	const event = {
		url,
		route: { id: t.routeId },
		params: { slug: GROUP.slug },
		locals: {},
		isDataRequest: kind === 'data',
		isSubRequest: false,
		tracing: { enabled: false },
		request: new Request(url, post ? { method: 'POST', headers, body: form() } : { headers }),
		cookies: {
			get: (name: string) => (name === 'community_session' ? (c.cookie ?? undefined) : undefined),
			delete: () => assert.fail('a valid session cookie was deleted')
		},
		setHeaders: () => {},
		getClientAddress: () => '192.0.2.1'
	} as never;
	const state = {
		tracing: { record_span: ({ fn }: { fn: (current: object) => unknown }) => fn({}) }
	};
	try {
		return await with_request_store({ event, state }, () =>
			handle({ event, resolve: (e: never) => dispatch(e, state, t, kind) })
		);
	} catch (e) {
		if (!isRedirect(e)) throw e;
		// What SvelteKit's respond() makes of a redirect thrown out of handle.
		if (kind === 'data') return redirect_json_response(e);
		if (kind === 'action') return action_json_redirect(e);
		return new Response(null, { status: e.status, headers: { location: e.location } });
	}
}

const loginFor = (path: string) => `/?login=1&next=${encodeURIComponent(path)}`;

function assertGuestRedirect(res: Response, path: string) {
	assert.equal(res.status, 303);
	assert.equal(res.headers.get('location'), loginFor(path));
}

function targetOf(routeId: string): Pick<Target, 'routeId' | 'path'> {
	return { routeId: `/${routeId}`, path: `/${routeId.replace('[slug]', GROUP.slug)}` };
}

function asCaller(caller: Caller, body: () => Promise<void>) {
	return async () => {
		admin = CALLERS[caller].admin;
		moderator = CALLERS[caller].moderator;
		resetWrites();
		unexpected.length = 0;
		try {
			await body();
			assert.deepEqual(unexpected, [], 'a request raised an unexpected error');
		} finally {
			admin = false;
			moderator = false;
		}
	};
}

const loadTargets = loads.map(({ name, run }) => ({
	name,
	target: { ...targetOf(name.replace(/ load$/, '')), load: run }
}));
const actionTargets = handlers
	.filter((h) => h.name.startsWith('group/[slug]/admin') && h.name.includes(' ?/'))
	.map(({ name, run }) => {
		const [routeId, action] = name.split(' ?/');
		return {
			name,
			target: { ...targetOf(routeId), search: `?/${action}`, actions: { [action]: run } }
		};
	});
assert.ok(
	loadTargets.length === 9 && actionTargets.length === handlers.length - 3,
	`expected 9 admin pages and every admin action, got ${loadTargets.length} and ${actionTargets.length}`
);

for (const { name, target } of loadTargets) {
	for (const caller of Object.keys(CALLERS) as Caller[]) {
		const reaches = caller === 'admin' || (caller === 'moderator' && MODERATOR_REACHES.has(name));
		const expected = caller === 'guest' ? 303 : reaches ? 200 : 403;
		test(
			`F10 ${name} as ${caller}: ${expected}`,
			asCaller(caller, async () => {
				const page = await send(target, 'page', caller);
				const data = await send(target, 'data', caller);
				// A data request answers 200 and carries its outcome in the body.
				assert.equal(data.status, 200, `__data.json answered ${data.status}`);
				const body = await data.json();
				if (caller === 'guest') {
					assertGuestRedirect(page, target.path);
					assert.deepEqual(body, { type: 'redirect', location: loginFor(target.path) });
				} else {
					assert.equal(page.status, expected, `the page answered ${page.status}`);
					const leaf = body.nodes[3];
					if (reaches) assert.equal(leaf.type, 'data', JSON.stringify(leaf));
					else assert.deepEqual([leaf.type, leaf.status], ['error', 403]);
				}
				assert.equal(writeCount(), 0, 'a page load wrote');
			})
		);
	}
}

for (const { name, target } of actionTargets) {
	for (const caller of Object.keys(CALLERS) as Caller[]) {
		const reaches = caller === 'admin' || (caller === 'moderator' && MODERATOR_REACHES.has(name));
		const expected = caller === 'guest' ? 303 : reaches ? 200 : 403;
		test(
			`F10 ${name} as ${caller}: ${expected}`,
			asCaller(caller, async () => {
				const res = await send(target, 'action', caller);
				const body = await res.json();
				if (caller === 'guest') {
					assert.equal(res.status, 200);
					assert.deepEqual(body, {
						type: 'redirect',
						status: 303,
						location: loginFor(target.path)
					});
					assertGuestRedirect(await send(target, 'form', caller), target.path);
					assert.equal(writeCount(), 0, 'a guest left a side effect');
				} else if (reaches) {
					assert.equal(res.status, 200, JSON.stringify(body));
					assert.deepEqual([body.type, body.status], ['success', 200], JSON.stringify(body));
					if (READ_ONLY.has(name)) assert.equal(writeCount(), 0, 'a read-only action wrote');
					else assert.ok(writeCount() > 0, 'the reached action wrote nothing');
				} else {
					assert.equal(res.status, 403, JSON.stringify(body));
					assert.equal(body.type, 'error');
					assert.equal(writeCount(), 0, 'a refused caller left a side effect');
				}
			})
		);
	}
}

const exportTarget: Target = {
	...targetOf('group/[slug]/admin/export'),
	search: '?private=1',
	endpoint: roster.GET
};
for (const caller of Object.keys(CALLERS) as Caller[]) {
	const expected = caller === 'guest' ? 303 : caller === 'admin' ? 200 : 403;
	test(
		`F10 group/[slug]/admin/export GET ?private=1 as ${caller}: ${expected}`,
		asCaller(caller, async () => {
			const res = await send(exportTarget, 'endpoint', caller);
			if (caller === 'guest') assertGuestRedirect(res, exportTarget.path);
			else assert.equal(res.status, expected, `the export answered ${res.status}`);
			assert.equal(
				writes.auditIn.mock.callCount(),
				caller === 'admin' ? 1 : 0,
				'the private export audit row'
			);
		})
	);
}

test('F10 the moderator reaches the directory through requireDirectoryAccess', async () => {
	const { requireDirectoryAccess } = await import('$lib/server/route-guards');
	moderator = true;
	admin = false;
	try {
		const got = await requireDirectoryAccess(
			{ slug: GROUP.slug },
			post(CALLERS.moderator.user).locals as never
		);
		assert.equal(got.member, null);
		moderator = false;
		await assert.rejects(
			requireDirectoryAccess({ slug: GROUP.slug }, post(CALLERS.moderator.user).locals as never),
			is403
		);
	} finally {
		moderator = false;
	}
});
