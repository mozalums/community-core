import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { register, registerHooks } from 'node:module';
import { beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';
import { fakeRequestDb } from '../../../../lib/server/requests-fake';

// F10: the moderator tier. Everything from the postgres module up is real:
// groupRole and isGroupAdmin, the guards, lockAdminChange, the Admin access
// and Requests routes and requests.ts. The database is access_request and
// member from requests-fake, plus group and group_admin modeled here with the
// role column, so a guard that read the wrong column or skipped the role
// filter would answer differently from Postgres.

const GROUP = {
	id: '00000000-0000-4000-8000-0000000000f1',
	slug: 'moz',
	name: 'Moz',
	landing_md: '# draft',
	status: 'active',
	showcase_enabled: true,
	showcase_max: null,
	showcase_random: false
};
const user = (local: string) => ({
	id: `u-${local}`,
	subject: `email:${local}@example.org`,
	email: `${local}@example.org`,
	name: local,
	image: ''
});
const ADMIN = user('admin');
const MOD = user('mod');
const MEMBER = user('member');
const SUPER = user('super');
const NOBODY = user('nobody');

type Grant = { email: string | null; role: string; created_at: Date };
const admins = new Map<string, Grant>();
let failRoleLookup = false;
const warnings: string[] = [];

const db = fakeRequestDb();
const ok = (rows: unknown[]) => ({ rows, rowCount: rows.length });

// group and group_admin, answered before requests-fake sees the statement.
function adminSql(text: string, v: unknown[]) {
	if (/FROM "group" WHERE slug = \$1/.test(text)) return ok(v[0] === GROUP.slug ? [GROUP] : []);
	if (/FROM "group" WHERE id = \$1 FOR NO KEY UPDATE/.test(text)) return ok([{ one: 1 }]);
	if (/^\s*SELECT 1 AS one FROM group_admin/.test(text)) {
		const g = admins.get(String(v[1]));
		const adminOnly = /AND role = 'admin'/.test(text);
		return ok(g && (!adminOnly || g.role === 'admin') ? [{ one: 1 }] : []);
	}
	if (/^\s*SELECT ident_subject, email, role FROM group_admin[\s\S]*FOR UPDATE/.test(text)) {
		const g = admins.get(String(v[1]));
		return ok(g ? [{ ident_subject: String(v[1]), email: g.email, role: g.role }] : []);
	}
	if (/^\s*SELECT role FROM group_admin/.test(text)) {
		if (failRoleLookup) throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
		const g = admins.get(String(v[1]));
		return ok(g ? [{ role: g.role }] : []);
	}
	if (/FROM group_admin\s+WHERE group_id = \$1 ORDER BY/.test(text)) {
		return ok(
			[...admins].map(([subject, g]) => ({
				ident_subject: subject,
				email: g.email,
				role: g.role,
				created_at: g.created_at
			}))
		);
	}
	if (/^\s*INSERT INTO group_admin/.test(text)) {
		const [, subject, email, role] = v as string[];
		if (admins.has(subject)) return ok([]);
		admins.set(subject, { email, role, created_at: new Date('2026-12-01') });
		return { rows: [], rowCount: 1 };
	}
	if (/^\s*UPDATE group_admin/.test(text)) {
		const [, subject, role] = v as string[];
		const g = admins.get(subject);
		if (!g) return ok([]);
		const from = g.role;
		g.role = role;
		return ok([{ ident_subject: subject, email: g.email, from }]);
	}
	if (/^\s*DELETE FROM group_admin/.test(text)) {
		const subject = String(v[1]);
		const g = admins.get(subject);
		if (!g) return ok([]);
		admins.delete(subject);
		return ok([{ ident_subject: subject, email: g.email, role: g.role }]);
	}
	return null;
}

mock.module('$lib/server/postgres', {
	namedExports: {
		query: async (t: string, v: unknown[] = []) => adminSql(t, v) ?? db.query(t, v),
		withTransaction: <T>(fn: (c: unknown) => Promise<T>) =>
			db.withTransaction((c) =>
				fn({
					query: async (t: string, v: unknown[] = []) =>
						adminSql(t, v) ?? (c as { query: typeof db.query }).query(t, v)
				})
			),
		pgPool: () => assert.fail('nothing here opens a pool')
	}
});
mock.module('$lib/server/admin', {
	namedExports: { isAdmin: (s: string | null | undefined) => s === SUPER.subject }
});
mock.module('$lib/server/log', {
	namedExports: {
		log: { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error() {} }
	}
});
const { auditIn: coreAuditIn } = await import('../../../../lib/server/audit-core');
mock.module('$lib/server/audit', {
	namedExports: {
		auditIn: coreAuditIn,
		actorOf: (u: typeof ADMIN | null) => ({
			actorSubject: u?.subject ?? null,
			actorEmail: u?.email ?? null
		})
	}
});
// The member table as resolveMember reads it: by subject, then by address
// (citext, so case-insensitive), active rows of the given group only, binding
// an unbound row's subject unless the caller passes `bind: false`.
type Row = { group: string; email: string; subject: string | null; status: string };
const roster: Row[] = [];
const OTHER_GROUP = '00000000-0000-4000-8000-0000000000f2';
const lookups: { bind: boolean; inTx: boolean }[] = [];
mock.module('$lib/server/members', {
	namedExports: {
		resolveMember: async (
			groupId: string,
			email: string | null,
			subject: string | null,
			{ bind = true, db: tx }: { bind?: boolean; db?: unknown } = {}
		) => {
			lookups.push({ bind, inTx: tx !== undefined });
			const live = roster.filter((r) => r.group === groupId && r.status === 'active');
			const row =
				(subject && live.find((r) => r.subject === subject)) ||
				(email && live.find((r) => r.email.toLowerCase() === email.toLowerCase()));
			if (!row) return { member: null, firstLogin: false };
			if (bind && subject && !row.subject) row.subject = subject;
			return { member: { id: `m-${row.email}`, email: row.email }, firstLogin: false };
		},
		setSourceRow: () => assert.fail('the sheet was reached')
	}
});
const mail: string[] = [];
mock.module('$lib/server/email', {
	namedExports: {
		sendMembershipApprovedEmail: async (o: { to: string }) => void mail.push(o.to),
		sendMembershipRequestNotice: async () => true
	}
});
const revoked: string[] = [];
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteUserSessions: async (s: string) => {
			revoked.push(s);
			return 1;
		}
	}
});

// The Svelte files below render on the server, with SvelteKit's $app modules
// stubbed: the admin nav reads the page store, the access page enhances forms.
register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$app/forms': 'export const enhance = () => ({ destroy() {} });',
    '$app/stores': 'export const page = { subscribe(run) { run({ url: new URL("http://localhost/group/moz/admin/requests"), params: {} }); return () => {}; } };'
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

const { groupRole, isGroupAdmin, lockAdminChange } = await import('../../../../lib/server/groups');
const { requireGroupAdmin, requireGroupModerator, requireDirectoryAccess } =
	await import('../../../../lib/server/route-guards');
type Handler = (e: unknown) => Promise<unknown>;
const access = (await import('./access/+page.server')) as unknown as {
	load: Handler;
	actions: Record<string, Handler>;
};
const requests = (await import('./requests/+page.server')) as unknown as {
	load: Handler;
	actions: Record<string, Handler>;
};
const adminLayout = (await import('./+layout.server')) as unknown as { load: Handler };
const { render } = await import('svelte/server');
const { default: AdminNav } = await import('./+layout.svelte');
const { default: AccessPage } = await import('./access/+page.svelte');

beforeEach(() => {
	roster.length = 0;
	roster.push(
		{ group: GROUP.id, email: ADMIN.email, subject: ADMIN.subject, status: 'active' },
		{ group: GROUP.id, email: MEMBER.email, subject: MEMBER.subject, status: 'active' },
		{ group: GROUP.id, email: 'helper@example.org', subject: null, status: 'active' },
		{ group: GROUP.id, email: 'peer@example.org', subject: null, status: 'active' }
	);
	lookups.length = 0;
	admins.clear();
	admins.set(ADMIN.subject, { email: ADMIN.email, role: 'admin', created_at: new Date() });
	admins.set(MOD.subject, { email: MOD.email, role: 'moderator', created_at: new Date() });
	db.reset();
	failRoleLookup = false;
	warnings.length = 0;
	mail.length = 0;
	revoked.length = 0;
});

function event(path: string, who: typeof ADMIN | null, body?: Record<string, string>) {
	const url = new URL(`https://www.example.org/group/moz/admin/${path}`);
	const fd = new FormData();
	for (const [k, v] of Object.entries(body ?? {})) fd.set(k, v);
	return {
		params: { slug: GROUP.slug },
		locals: { user: who, session: null, sessionId: who ? 's-1' : null },
		url,
		request: new Request(url, body ? { method: 'POST', body: fd } : undefined)
	};
}

async function statusOf(run: () => Promise<unknown>): Promise<number> {
	try {
		const out = (await run()) as { status?: number } | undefined;
		return out?.constructor?.name === 'ActionFailure' ? out.status! : 200;
	} catch (e) {
		const status = (e as { status?: number }).status;
		if (typeof status === 'number') return status;
		throw e;
	}
}

// Audit rows as requests-fake stores them: auditParams order.
const audits = () =>
	db.audits.map((v) => ({
		action: v[1] as string,
		actor: v[2] as string | null,
		targetSubject: v[7] as string | null,
		meta: JSON.parse(String(v[11])) as Record<string, unknown>
	}));

function pending(email: string): string {
	const id = `00000000-0000-4000-8000-${String(db.requests.length + 100).padStart(12, '0')}`;
	db.requests.push({
		id,
		group_id: GROUP.id,
		email,
		ident_subject: `email:${email}`,
		name: 'Nomi Vance',
		data: { name: 'Nomi Vance' },
		status: 'pending',
		decided_at: null,
		decided_by: null,
		deny_reason: null,
		created_at: db.requests.length + 1
	});
	return id;
}

// ---------------------------------------------------------------------------
// Requirement 2: groupRole
// ---------------------------------------------------------------------------

test('F10 R2: groupRole answers each tier, and isGroupAdmin is true for admin only', async () => {
	assert.equal(await groupRole(GROUP.id, ADMIN.subject), 'admin');
	assert.equal(await groupRole(GROUP.id, MOD.subject), 'moderator');
	assert.equal(await groupRole(GROUP.id, NOBODY.subject), null);
	assert.equal(await groupRole(GROUP.id, null), null);
	assert.equal(await isGroupAdmin(GROUP.id, ADMIN.subject), true);
	assert.equal(await isGroupAdmin(GROUP.id, MOD.subject), false);
	assert.equal(await isGroupAdmin(GROUP.id, NOBODY.subject), false);
});

test('F10 R2: an ADMIN_SUBJECTS subject is admin with no I/O, even with Postgres down', async () => {
	failRoleLookup = true;
	db.statements.length = 0;
	assert.equal(await groupRole(GROUP.id, SUPER.subject), 'admin');
	assert.equal(await isGroupAdmin(GROUP.id, SUPER.subject), true);
	assert.deepEqual(db.statements, []);
});

test('F10 R2: a failed lookup answers null and logs, failing closed', async () => {
	failRoleLookup = true;
	assert.equal(await groupRole(GROUP.id, MOD.subject), null);
	assert.equal(await groupRole(GROUP.id, ADMIN.subject), null);
	assert.deepEqual(warnings, ['group-admin.lookup-failed', 'group-admin.lookup-failed']);
});

// ---------------------------------------------------------------------------
// Requirements 3 and 5: the guards
// ---------------------------------------------------------------------------

test('F10 R3: requireGroupModerator admits admin and moderator with the same 403 otherwise', async () => {
	const locals = (u: typeof ADMIN | null) => ({ user: u }) as App.Locals;
	for (const u of [ADMIN, MOD, SUPER]) {
		assert.equal((await requireGroupModerator({ slug: 'moz' }, locals(u))).id, GROUP.id);
	}
	for (const u of [MEMBER, NOBODY, null]) {
		const mine = await requireGroupModerator({ slug: 'moz' }, locals(u)).catch((e) => e);
		const theirs = await requireGroupAdmin({ slug: 'moz' }, locals(u)).catch((e) => e);
		assert.equal(mine.status, 403);
		assert.deepEqual(mine.body, theirs.body);
	}
	await assert.rejects(requireGroupAdmin({ slug: 'moz' }, locals(MOD)), { status: 403 });
});

test('F10 R5: requireDirectoryAccess admits a moderator who is not a member', async () => {
	const got = await requireDirectoryAccess({ slug: 'moz' }, { user: MOD } as App.Locals);
	assert.equal(got.member, null);
	assert.equal(got.user.subject, MOD.subject);
	await assert.rejects(requireDirectoryAccess({ slug: 'moz' }, { user: NOBODY } as App.Locals), {
		status: 403
	});
});

// ---------------------------------------------------------------------------
// Requirement 4: the admin layout and its nav
// ---------------------------------------------------------------------------

const ADMIN_ROUTE_IDS = [
	'',
	'/requests',
	'/import',
	'/landing',
	'/access',
	'/repo-access',
	'/audit'
]
	.map((p) => `/group/[slug]/admin${p}`)
	.concat('/group/[slug]/admin/export');

test('F10 R4: the admin layout admits a moderator on Requests and nowhere else', async () => {
	const parents = {
		admin: { isGroupAdmin: true, groupRole: 'admin' },
		moderator: { isGroupAdmin: false, groupRole: 'moderator' },
		member: { isGroupAdmin: false, groupRole: null, member: { id: 'm' } },
		guest: { isGroupAdmin: false, groupRole: null }
	};
	for (const id of ADMIN_ROUTE_IDS) {
		for (const [who, parent] of Object.entries(parents)) {
			const status = await statusOf(() =>
				adminLayout.load({ parent: async () => ({ ...parent, group: GROUP }), route: { id } })
			);
			const want =
				who === 'admin' || (who === 'moderator' && id === '/group/[slug]/admin/requests')
					? 200
					: 403;
			assert.equal(status, want, `${who} on ${id}`);
		}
	}
});

test('F10 R4: a moderator is shown only Requests in the admin nav', () => {
	const nav = (data: object) =>
		render(AdminNav, {
			props: { data: { group: GROUP, repoAccess: false, ...data }, children: () => '' } as never
		}).body;
	const links = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(links(nav({ isGroupAdmin: false, groupRole: 'moderator' })), [
		'/group/moz/admin/requests'
	]);
	assert.deepEqual(links(nav({ isGroupAdmin: true, groupRole: 'admin' })), [
		'/group/moz/admin',
		'/group/moz/admin/requests',
		'/group/moz/admin/import',
		'/group/moz/admin/landing',
		'/group/moz/admin/location',
		'/group/moz/admin/access',
		'/group/moz/admin/api-tokens',
		'/group/moz/admin/audit'
	]);
});

// ---------------------------------------------------------------------------
// Requirements 7 and 9: a moderator works the request queue end to end
// ---------------------------------------------------------------------------

test('F10 R9: a moderator loads the queue, approves one request and denies another', async () => {
	const approveId = pending('ada@example.org');
	const denyId = pending('bob@example.org');

	const loaded = (await requests.load(event('requests', MOD))) as {
		requests: { id: string }[];
	};
	assert.deepEqual(
		loaded.requests.map((r) => r.id),
		[approveId, denyId]
	);

	const approved = (await requests.actions.approve(
		event('requests', MOD, { id: approveId, email: 'ada@example.org' })
	)) as { message: string };
	assert.match(approved.message, /Approved ada@example\.org/);
	assert.ok(db.members.some((m) => m.email === 'ada@example.org' && m.status === 'active'));
	assert.deepEqual(mail, ['ada@example.org']);

	const denied = (await requests.actions.deny(
		event('requests', MOD, { id: denyId, email: 'bob@example.org', reason: 'not known' })
	)) as { message: string };
	assert.match(denied.message, /Denied bob@example\.org/);
	assert.equal(db.requests.find((r) => r.id === denyId)?.status, 'denied');
	assert.deepEqual(revoked, ['email:bob@example.org']);

	// R7: the same rows an admin's decision writes, with the moderator as actor.
	const decisions = audits().filter((a) => a.action.startsWith('request.'));
	assert.deepEqual(
		decisions.map((a) => [a.action, a.actor]),
		[
			['request.approved', MOD.subject],
			['request.denied', MOD.subject]
		]
	);
});

test('F10 R7: an admin decision writes the same request rows a moderator decision does', async () => {
	const kinds = async (who: typeof ADMIN) => {
		db.reset();
		const a = pending('ada@example.org');
		const b = pending('bob@example.org');
		await requests.actions.approve(event('requests', who, { id: a }));
		await requests.actions.deny(event('requests', who, { id: b }));
		// The fake's member ids keep counting across resets; the rest must match.
		return audits().map((x) => ({
			...x,
			actor: x.actor === who.subject ? 'ACTOR' : x.actor,
			meta: { ...x.meta, memberId: typeof x.meta.memberId }
		}));
	};
	assert.deepEqual(await kinds(MOD), await kinds(ADMIN));
});

test('F10 R9: a member and a stranger cannot decide a request', async () => {
	const id = pending('ada@example.org');
	for (const who of [MEMBER, NOBODY, null]) {
		assert.equal(
			await statusOf(() => requests.actions.approve(event('requests', who, { id }))),
			403
		);
		assert.equal(await statusOf(() => requests.actions.deny(event('requests', who, { id }))), 403);
	}
	assert.equal(db.requests[0].status, 'pending');
	assert.deepEqual(db.audits, []);
});

// ---------------------------------------------------------------------------
// Requirements 6 and 7: Admin access
// ---------------------------------------------------------------------------

test('F10 R6: a moderator can neither load Admin access nor post any of its actions', async () => {
	assert.equal(await statusOf(() => access.load(event('access', MOD))), 403);
	const bodies: Record<string, Record<string, string>> = {
		grant: { email: 'new@example.org', role: 'admin' },
		setRole: { subject: MOD.subject, role: 'admin' },
		revoke: { subject: ADMIN.subject }
	};
	assert.deepEqual(Object.keys(access.actions).sort(), Object.keys(bodies).sort());
	for (const [name, body] of Object.entries(bodies)) {
		assert.equal(await statusOf(() => access.actions[name](event('access', MOD, body))), 403, name);
	}
	assert.equal(admins.get(MOD.subject)?.role, 'moderator');
	assert.ok(admins.has(ADMIN.subject));
	assert.ok(!admins.has('email:new@example.org'));
	assert.deepEqual(db.audits, []);
});

test('F10 R6: the moderator refused on the grant action, the case named in R9', async () => {
	const status = await statusOf(() =>
		access.actions.grant(event('access', MOD, { email: 'friend@example.org', role: 'moderator' }))
	);
	assert.equal(status, 403);
	assert.ok(!admins.has('email:friend@example.org'));
});

test('F10 R6: Admin access lists each grant with its role', async () => {
	const data = (await access.load(event('access', ADMIN))) as {
		admins: { subject: string; role: string }[];
	};
	assert.deepEqual(
		data.admins.map((a) => [a.subject, a.role]),
		[
			[ADMIN.subject, 'admin'],
			[MOD.subject, 'moderator']
		]
	);
	const html = render(AccessPage, {
		props: { data: { ...data, group: GROUP, self: ADMIN.subject }, form: null } as never
	}).body;
	assert.match(html, /mod@example\.org[\s\S]*Moderator ·/);
	assert.match(html, /admin@example\.org[\s\S]*Admin ·/);
	assert.match(html, /name="role"[\s\S]*value="moderator"/);
	assert.match(html, /Make admin/);
});

test('F10 R6 R7: an admin grants either role, changes it, and revokes it, each audited', async () => {
	const grant = (email: string, role: string) =>
		access.actions.grant(event('access', ADMIN, { email, role })) as Promise<{ message: string }>;

	assert.match((await grant('helper@example.org', 'moderator')).message, /now a moderator/);
	assert.match((await grant('peer@example.org', 'admin')).message, /now an admin/);
	assert.equal(admins.get('email:helper@example.org')?.role, 'moderator');
	assert.equal(admins.get('email:peer@example.org')?.role, 'admin');
	// A repeat grant leaves the role as it was.
	await grant('helper@example.org', 'admin');
	assert.equal(admins.get('email:helper@example.org')?.role, 'moderator');
	assert.equal(
		await statusOf(() => grant('x@example.org', 'owner')),
		400,
		'a role outside the two was accepted'
	);

	const set = (subject: string, role: string) =>
		access.actions.setRole(event('access', ADMIN, { subject, role })) as Promise<{
			message: string;
		}>;
	assert.match((await set('email:helper@example.org', 'admin')).message, /now an admin/);
	assert.equal(admins.get('email:helper@example.org')?.role, 'admin');
	assert.match((await set('email:helper@example.org', 'moderator')).message, /now a moderator/);
	assert.match((await set('email:helper@example.org', 'moderator')).message, /already/);

	const revoke = (subject: string) =>
		access.actions.revoke(event('access', ADMIN, { subject })) as Promise<{ message: string }>;
	assert.match((await revoke('email:helper@example.org')).message, /no longer a moderator/);
	assert.match((await revoke('email:peer@example.org')).message, /no longer an admin/);
	assert.ok(!admins.has('email:helper@example.org'));

	assert.deepEqual(
		audits().map((a) => [a.action, a.actor, a.targetSubject, a.meta]),
		[
			['group-admin.granted', ADMIN.subject, 'email:helper@example.org', { role: 'moderator' }],
			['group-admin.granted', ADMIN.subject, 'email:peer@example.org', { role: 'admin' }],
			[
				'group-admin.role-changed',
				ADMIN.subject,
				'email:helper@example.org',
				{ role: 'admin', from: 'moderator' }
			],
			[
				'group-admin.role-changed',
				ADMIN.subject,
				'email:helper@example.org',
				{ role: 'moderator', from: 'admin' }
			],
			['group-admin.revoked', ADMIN.subject, 'email:helper@example.org', { role: 'moderator' }],
			['group-admin.revoked', ADMIN.subject, 'email:peer@example.org', { role: 'admin' }]
		]
	);
});

test('F10 R6: an admin cannot demote themselves to moderator', async () => {
	const res = (await access.actions.setRole(
		event('access', ADMIN, { subject: ADMIN.subject.toUpperCase(), role: 'moderator' })
	)) as { status: number; data: { error: string } };
	assert.equal(res.status, 400);
	assert.match(res.data.error, /cannot change your own role/);
	assert.equal(admins.get(ADMIN.subject)?.role, 'admin');
	assert.deepEqual(db.audits, []);
});

test('F10 R6: lockAdminChange refuses an actor whose row is moderator', async () => {
	const tx = { query: async (t: string, v: unknown[] = []) => adminSql(t, v) ?? ok([]) } as never;
	assert.equal(await lockAdminChange(tx, GROUP.id, ADMIN.subject), true);
	assert.equal(await lockAdminChange(tx, GROUP.id, SUPER.subject), true);
	assert.equal(await lockAdminChange(tx, GROUP.id, MOD.subject), false);
	assert.equal(await lockAdminChange(tx, GROUP.id, NOBODY.subject), false);
});

test('F10 R6: an admin demoted to moderator after their guard passed changes nothing', async () => {
	// The guard has already read the role when the transaction opens; the
	// demotion lands in between, so only the re-check under the lock sees it.
	const real = db.withTransaction;
	const spy = mock.method(db, 'withTransaction', (fn: (c: unknown) => Promise<unknown>) => {
		admins.get(ADMIN.subject)!.role = 'moderator';
		return real(fn);
	});
	try {
		const res = (await access.actions.grant(
			event('access', ADMIN, { email: 'late@example.org', role: 'admin' })
		)) as { status: number };
		assert.equal(spy.mock.callCount(), 1);
		assert.equal(res.status, 403);
		assert.ok(!admins.has('email:late@example.org'));
		assert.deepEqual(db.audits, []);
	} finally {
		spy.mock.restore();
	}
});

// ---------------------------------------------------------------------------
// Requirement 8: the docs
// ---------------------------------------------------------------------------

const doc = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');
const section = (text: string, heading: string) =>
	text.split(new RegExp(`^## ${heading}$`, 'm'))[1]?.split(/^## /m)[0] ?? '';

test('F10 R8: features.md describes the three tiers under Admin access and Membership requests', () => {
	const features = doc('docs/features.md');
	const accessDoc = section(features, 'Admin access');
	assert.match(accessDoc, /three tiers/);
	for (const tier of ['Admin', 'Moderator', 'Member']) {
		assert.match(accessDoc, new RegExp(`^\\| ${tier}\\s+\\|`, 'm'), `no ${tier} row`);
	}
	assert.match(accessDoc, /\| Moderator .*`\/admin\/requests`.*directory/);
	assert.match(accessDoc, /change a grant's role/);
	assert.match(accessDoc, /cannot revoke their own grant or change their own role/);
	assert.match(accessDoc, /a `moderator` row does not pass/);
	const requestsDoc = section(features, 'Membership requests');
	assert.match(requestsDoc, /\*\*Admins\*\* and \*\*moderators\*\* review at `\/admin\/requests`/);
	assert.match(requestsDoc, /moderator as actor/);
	for (const action of ['granted', 'role-changed', 'revoked']) {
		assert.match(features, new RegExp(`\\| \`group-admin\\.${action}\`.*role.*\`meta\``));
	}
});

test('F10 R8: data-model.md documents group_admin.role', () => {
	const model = doc('docs/data-model.md');
	assert.match(model, /\*\*`group_admin`\*\*: `group_id`, `ident_subject`, `email`, `role`/);
	assert.match(
		model,
		/`role` \(text, `NOT NULL`, default `admin`.*`admin` or `moderator`; migration 32\)/
	);
});

// ---------------------------------------------------------------------------
// Requirements 10, 11 and 13: every community role is held by a member
// ---------------------------------------------------------------------------

type Failure = { status: number; data: { error: string } };
const NOT_MEMBER = /is not an active member of this group/;

// No row, a removed row, and an active row in another group: none is an active
// member of this group.
function seedOutsiders() {
	roster.push(
		{ group: GROUP.id, email: 'gone@example.org', subject: null, status: 'removed' },
		{ group: OTHER_GROUP, email: 'elsewhere@example.org', subject: null, status: 'active' }
	);
	return ['nobody@example.org', 'gone@example.org', 'elsewhere@example.org'];
}

test('F10 R10 R13: a grant to a non-member is refused for either role, writing nothing', async () => {
	for (const email of seedOutsiders()) {
		for (const role of ['admin', 'moderator']) {
			const res = (await access.actions.grant(event('access', ADMIN, { email, role }))) as Failure;
			assert.equal(res.status, 400, `${email} as ${role}`);
			assert.match(res.data.error, NOT_MEMBER);
			assert.ok(res.data.error.includes(email), 'the refusal does not name the address');
			assert.ok(!admins.has(`email:${email}`), `${email} was granted`);
		}
	}
	assert.deepEqual(db.audits, []);
	// R13: the refused grants bound no subject to the removed or foreign rows.
	assert.deepEqual(
		roster.filter((r) => r.email !== ADMIN.email && r.email !== MEMBER.email).map((r) => r.subject),
		[null, null, null, null]
	);
	assert.ok(lookups.length > 0 && lookups.every((l) => !l.bind && l.inTx), JSON.stringify(lookups));
});

test('F10 R10 R13: a role change on a non-member grant is refused, writing nothing', async () => {
	for (const email of seedOutsiders()) {
		admins.set(`email:${email}`, { email, role: 'moderator', created_at: new Date() });
		const res = (await access.actions.setRole(
			event('access', ADMIN, { subject: `email:${email}`, role: 'admin' })
		)) as Failure;
		assert.equal(res.status, 400, email);
		assert.match(res.data.error, NOT_MEMBER);
		assert.ok(res.data.error.includes(email));
		assert.equal(admins.get(`email:${email}`)?.role, 'moderator', `${email} was promoted`);
	}
	// A grant row with no email column is checked by the address in its subject.
	admins.set('email:nobody@example.org', { email: null, role: 'admin', created_at: new Date() });
	const res = (await access.actions.setRole(
		event('access', ADMIN, { subject: 'email:nobody@example.org', role: 'moderator' })
	)) as Failure;
	assert.equal(res.status, 400);
	assert.equal(admins.get('email:nobody@example.org')?.role, 'admin');
	assert.deepEqual(db.audits, []);
	assert.ok(lookups.every((l) => !l.bind && l.inTx));
});

test('F10 R10 R13: a grant and a role change for an active member go through, matched case-insensitively and unbound', async () => {
	roster.push({ group: GROUP.id, email: 'Casey@Example.ORG', subject: null, status: 'active' });
	const granted = (await access.actions.grant(
		event('access', ADMIN, { email: ' CASEY@example.org ', role: 'moderator' })
	)) as { message: string };
	assert.match(granted.message, /casey@example\.org is now a moderator/);
	assert.equal(admins.get('email:casey@example.org')?.role, 'moderator');
	const changed = (await access.actions.setRole(
		event('access', ADMIN, { subject: 'email:casey@example.org', role: 'admin' })
	)) as { message: string };
	assert.match(changed.message, /now an admin/);
	assert.equal(admins.get('email:casey@example.org')?.role, 'admin');
	assert.equal(
		roster.find((r) => r.email === 'Casey@Example.ORG')?.subject,
		null,
		'the grant bound a subject'
	);
	assert.deepEqual(
		audits().map((a) => a.action),
		['group-admin.granted', 'group-admin.role-changed']
	);
});

test('F10 R10 R11 R13: revoking a non-member grant succeeds', async () => {
	admins.set('email:stale@example.org', {
		email: 'stale@example.org',
		role: 'admin',
		created_at: new Date()
	});
	const res = (await access.actions.revoke(
		event('access', ADMIN, { subject: 'email:stale@example.org' })
	)) as { message: string };
	assert.match(res.message, /stale@example\.org is no longer an admin/);
	assert.ok(!admins.has('email:stale@example.org'));
	assert.deepEqual(
		audits().map((a) => [a.action, a.targetSubject, a.meta]),
		[['group-admin.revoked', 'email:stale@example.org', { role: 'admin' }]]
	);
});

test('F10 R11 R13: Admin access marks a non-member grant "Not a member" and leaves a member\'s unmarked', async () => {
	admins.set('email:stale@example.org', {
		email: 'stale@example.org',
		role: 'admin',
		created_at: new Date()
	});
	const data = (await access.load(event('access', ADMIN))) as {
		admins: { subject: string; member: boolean }[];
	};
	assert.deepEqual(
		data.admins.map((a) => [a.subject, a.member]),
		[
			[ADMIN.subject, true],
			[MOD.subject, false],
			['email:stale@example.org', false]
		]
	);
	assert.equal(roster.find((r) => r.email === ADMIN.email)?.subject, ADMIN.subject);
	assert.ok(lookups.every((l) => !l.bind));
	const html = render(AccessPage, {
		props: { data: { ...data, group: GROUP, self: ADMIN.subject }, form: null } as never
	}).body;
	const item = (email: string) =>
		html.split('<li').find((li) => li.includes(email)) ?? assert.fail(`${email} not listed`);
	assert.match(item('stale@example.org'), /Not a member/);
	assert.match(item('mod@example.org'), /Not a member/);
	assert.doesNotMatch(item('admin@example.org'), /Not a member/);
	assert.match(item('stale@example.org'), /\?\/revoke/);
});

test('F10 R10 R13: an ADMIN_SUBJECTS operator with no member row passes requireGroupAdmin and can grant', async () => {
	assert.equal(
		roster.some((r) => r.email === SUPER.email),
		false
	);
	assert.equal(
		(await requireGroupAdmin({ slug: 'moz' }, { user: SUPER } as App.Locals)).id,
		GROUP.id
	);
	assert.equal(await statusOf(() => access.load(event('access', SUPER))), 200);
	const res = (await access.actions.grant(
		event('access', SUPER, { email: 'helper@example.org', role: 'moderator' })
	)) as { message: string };
	assert.match(res.message, /now a moderator/);
	assert.deepEqual(
		audits().map((a) => [a.action, a.actor]),
		[['group-admin.granted', SUPER.subject]]
	);
});

test('F10 R12: features.md Admin access states the membership rule and the operator exception', () => {
	const accessDoc = section(doc('docs/features.md'), 'Admin access');
	assert.match(accessDoc, /not an active member of this group/);
	assert.match(accessDoc, /`ADMIN_SUBJECTS` is how .* without being a member/);
	assert.match(accessDoc, /Not a member/);
	assert.match(accessDoc, /[Rr]evoking is never refused/);
});
