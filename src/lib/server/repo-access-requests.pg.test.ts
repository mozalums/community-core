import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isActionFailure, isHttpError, isRedirect } from '@sveltejs/kit';
import pg from 'pg';
import { loadSkinDir, skinDir, skinModuleSource } from '../skin/load';
import { FakeGithub, testAppKey } from './github-fake';

// F3 through the routes a browser reaches, against a real Postgres, a fake
// GitHub and the real sync: the member's request, cancel and give-up actions,
// the admin page's decisions, mode and blocks, F1's connect and callback, and
// migration 26. Every sync here is the app's own run over its own client.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
// Its own database, like repo-access.pg.test.ts: repo_grant and repo_sync are
// one table each, and migration 26 is rerun here.
const DB = `repo_access_req_${process.pid}_${randomBytes(4).toString('hex')}`;
let created = false;
const ownUrl = url ? Object.assign(new URL(url), { pathname: `/${DB}` }).toString() : null;
const pool = ownUrl ? new pg.Pool({ connectionString: ownUrl, max: 8 }) : null;
async function admin(sql: string) {
	const c = new pg.Client({ connectionString: url });
	await c.connect();
	try {
		await c.query(sql);
	} finally {
		await c.end();
	}
}

const SLUG = 'f3-repo-access';
const OTHER_SLUG = 'f3-other';
const REPO = 'example/skin';
const loaded = loadSkinDir(skinDir());
const on = {
	...loaded,
	skin: { ...loaded.skin, github_link: {}, repo_access: { repo: REPO, group: SLUG } }
};
register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return next(specifier, context);
  }`)
);

const KEY = testAppKey();
const APP_ID = '4242';
process.env.GITHUB_APP_ID = APP_ID;
process.env.GITHUB_APP_PRIVATE_KEY_B64 = KEY.b64;
process.env.GITHUB_OAUTH_CLIENT_ID = 'Iv1.f3client';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'f3-secret';
process.env.NOTIFY_ADMIN_ADDRESS = 'ops@example.org';

let gh = new FakeGithub('example', 'skin', KEY.publicKey, APP_ID);
// Who GitHub's OAuth flow says finished it; everything else is the App's API.
let oauthAccount: { id: number; login: string } = { id: 0, login: 'nobody' };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const u = new URL(typeof input === 'string' ? input : (input as Request).url);
	const json = (data: unknown) =>
		new Response(JSON.stringify(data), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	if (u.href === 'https://github.com/login/oauth/access_token')
		return json({ access_token: 'gho_f3' });
	if (u.hostname === 'api.github.com' && u.pathname === '/user') return json(oauthAccount);
	if (u.hostname !== 'api.github.com') throw new Error(`a test reached for ${u.href}`);
	return gh.fetch(input, init);
}) as typeof fetch;

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			try {
				await client.query('BEGIN');
				const out = await fn(client);
				await client.query('COMMIT');
				return out;
			} catch (e) {
				await client.query('ROLLBACK');
				throw e;
			} finally {
				client.release();
			}
		}
	}
});
const counters = new Map<string, number>();
const spent = new Set<string>();
mock.module('$lib/server/redis', {
	namedExports: {
		redis: {
			incrExpire: async (key: string) => {
				const n = (counters.get(key) ?? 0) + 1;
				counters.set(key, n);
				return n;
			},
			set: async (key: string) => (spent.has(key) ? null : (spent.add(key), 'OK')),
			get: async () => null
		}
	}
});
const groups: Record<
	string,
	{ id: string; slug: string; name: string; status: string; landingMd: null }
> = {};
const admins: Record<string, string> = {};
mock.module('$lib/server/groups', {
	namedExports: {
		getGroupBySlug: async (slug: string) => groups[slug] ?? null,
		resolveGroupAdmin: async (g: { slug: string }, u: { subject?: string } | null) =>
			!!u?.subject && admins[u.subject] === g.slug,
		resolveGroupRole: async (g: { slug: string }, u: { subject?: string } | null) => (!!u?.subject && admins[u.subject] === g.slug ? 'admin' : null)
	}
});
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/avatars', {
	namedExports: {
		avatarIdForOrCreate: async () => 'pub-1',
		emailMd5: (s: string) => s,
		ensureAvatarRows: async () => new Map(),
		avatarIdFor: async () => null,
		avatarIdsByEmailMd5: async () => new Map(),
		deleteAvatar: async () => {},
		putAvatar: async () => 'x',
		getAvatarByEmail: async () => null,
		recordGravatar: async () => {},
		ACCEPTED_TYPES: ['image/png'],
		MAX_AVATAR_BYTES: 1
	}
});
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteSession: async () => {},
		deleteUserSessions: async () => 0,
		SESSION_COOKIE_NAME: 'session',
		SESSION_COOKIE_OPTIONS: { path: '/' }
	}
});
const mail: { tag: string; to: string[]; text?: string }[] = [];
mock.module('$lib/server/mail', {
	namedExports: {
		sendMail: async (m: { tag: string; to: string[]; text?: string }) => void mail.push(m)
	}
});

const source = (p: string) => pathToFileURL(resolve(p)).href;
const { migrate } = await import('./migrations');
const { syncRepoAccess } = await import('./repo-access');
const { linkGithub } = await import('./github-link-store');
const { REFUSALS } = await import('./github-link');
const { requestAccess } = await import('./repo-access-requests');
const MEMBER = 'src/routes/group/[slug]/members/[id]';
const edit = await import(source(`${MEMBER}/edit/+page.server.ts`));
const connect = await import(source(`${MEMBER}/github/connect/+page.server.ts`));
const callback = await import(source(`${MEMBER}/github/callback/+page.server.ts`));
const page = await import(source('src/routes/group/[slug]/admin/repo-access/+page.server.ts'));

type User = { id: string; email: string; subject: string; name: string; image: string };
const userFor = (name: string): User => ({
	id: name,
	email: `${name}@f3.example.org`,
	subject: `email:${name}@f3.example.org`,
	name,
	image: ''
});
const ADMIN = userFor('admin');
const OTHER_ADMIN = userFor('other-admin');
type Member = { id: string; user: User; gid: number; login: string };

async function member(name: string, gid: number): Promise<Member> {
	const user = userFor(name);
	gh.user(gid, name);
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, ident_subject, name, data)
		 VALUES ($1, $2, $3, $4, jsonb_build_object('name', $4::text)) RETURNING id`,
		[groups[SLUG].id, user.email, user.subject, name]
	);
	return { id: rows[0].id, user, gid, login: name };
}

async function link(m: Member, gid = m.gid, login = m.login) {
	gh.user(gid, login);
	return linkGithub({
		group: groups[SLUG],
		memberId: m.id,
		owner: m.user,
		account: { id: String(gid), login },
		actor: { actorSubject: m.user.subject, actorEmail: m.user.email }
	});
}

const form = (fields: Record<string, string> = {}) => {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return body;
};
const event = (
	slug: string,
	user: User | null,
	path: string,
	fields?: Record<string, string>,
	id?: string
) => {
	const u = new URL(`https://www.example.org/group/${slug}${path}`);
	return {
		params: { slug, id: id ?? '' },
		locals: { user, session: null, sessionId: 'sid' },
		url: u,
		request: new Request(u, { method: 'POST', body: form(fields) }),
		cookies: { get: () => undefined, set() {}, delete() {} }
	};
};
// The member's own profile action, as the member or as someone else.
const own = (action: string, m: Member, as: User = m.user) =>
	edit.actions[action](event(SLUG, as, `/members/${m.id}/edit`, {}, m.id));
const adminDo = (action: string, fields: Record<string, string>, as = ADMIN, slug = SLUG) =>
	page.actions[action](event(slug, as, '/admin/repo-access', fields));

// The fields the admin page renders into a member's decision or removal form:
// the request it showed and the account it named.
async function shown(m: Member): Promise<Record<string, string>> {
	const data = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
	type Row = { memberId?: string; id?: string; requestId?: string | null; githubUserId?: string };
	const rows: Row[] = [...data.requests, ...data.denied, ...data.members];
	const row = rows.find((r) => (r.memberId ?? r.id) === m.id);
	assert.ok(row, `the admin page shows no row for ${m.login}`);
	return {
		memberId: m.id,
		requestId: row.requestId ?? '',
		githubUserId: row.githubUserId ?? ''
	};
}

async function catching(p: Promise<unknown>): Promise<unknown> {
	try {
		return await p;
	} catch (e) {
		return e;
	}
}
const status = (r: unknown) =>
	isHttpError(r as never) || isActionFailure(r as never) ? (r as { status: number }).status : 200;

async function sync() {
	for (let i = 0; i < 300; i++) {
		const r = await syncRepoAccess();
		if (r?.outcome !== 'busy') return r!;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail('the sync lock never came free');
}
const request = async (m: Member) =>
	(
		await pool!.query(
			`SELECT state, github_user_id::text AS gid, reason, decided_by FROM repo_access_request WHERE member_id = $1`,
			[m.id]
		)
	).rows[0] ?? null;
const linkedId = async (m: Member) =>
	(await pool!.query(`SELECT github_user_id::text AS gid FROM member WHERE id = $1`, [m.id]))
		.rows[0].gid as string | null;
// Revokes by whichever run made them: an action's own sync often gets there
// before the test's.
const revoked = async () =>
	(
		await pool!.query<{ login: string }>(
			`SELECT meta->>'login' AS login FROM audit_event WHERE action = 'repo-access.revoked' ORDER BY id`
		)
	).rows.map((r) => r.login);
const invited = (m: Member, gid = m.gid) => gh.invited(gid) !== undefined;
const audits = async (action: string) =>
	(
		await pool!.query<{ actor_subject: string | null; meta: Record<string, unknown> }>(
			`SELECT actor_subject, meta FROM audit_event WHERE category = 'authz' AND action = $1 ORDER BY id`,
			[action]
		)
	).rows;

before(async () => {
	if (!pool) return;
	await admin(`CREATE DATABASE ${DB}`);
	created = true;
	await migrate(pool);
	for (const slug of [SLUG, OTHER_SLUG]) {
		const { rows } = await pool.query<{ id: string }>(
			`INSERT INTO "group" (slug, name) VALUES ($1, $1) RETURNING id`,
			[slug]
		);
		groups[slug] = { id: rows[0].id, slug, name: slug, status: 'active', landingMd: null };
	}
	admins[ADMIN.subject] = SLUG;
	admins[OTHER_ADMIN.subject] = OTHER_SLUG;
});

after(async () => {
	if (!pool) return;
	await sync().catch(() => {});
	await pool.end();
	if (created) await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
});

beforeEach(async () => {
	if (!pool) return;
	// A sync an action asked for may still hold the lock; wait it out, then
	// start from nothing.
	await sync();
	await pool.query(`DELETE FROM member`);
	await pool.query(`DELETE FROM repo_grant`);
	await pool.query(`DELETE FROM repo_access_mode`);
	await pool.query(`DELETE FROM github_block`);
	await pool.query(`DELETE FROM audit_event`);
	gh = new FakeGithub('example', 'skin', KEY.publicKey, APP_ID);
	mail.length = 0;
	counters.clear();
});

test(
	'F3 R1: migration 26 turns every existing grant into an approval and revokes nobody',
	opts,
	async () => {
		await pool!.query(
			`DROP TABLE repo_access_request, github_block, repo_access_mode;
		 DELETE FROM schema_migrations WHERE version = 26`
		);
		const granted = await member('mig-granted', 201);
		const pending = await member('mig-invited', 202);
		const bare = await member('mig-bare', 203);
		for (const m of [granted, pending, bare])
			await pool!.query(`UPDATE member SET github_user_id = $2, github_login = $3 WHERE id = $1`, [
				m.id,
				m.gid,
				m.login
			]);
		await pool!.query(
			`INSERT INTO repo_grant (github_user_id, login, state, repo, invited_at, granted_at) VALUES
		 (201, 'mig-granted', 'granted', $1, now(), now()), (202, 'mig-invited', 'invited', $1, now(), NULL)`,
			[REPO]
		);
		gh.collaborators.set(201, { id: 201, login: 'mig-granted', role: 'read' });
		gh.invitations.push({
			id: 1,
			invitee: { id: 202, login: 'mig-invited' },
			inviter: { id: 4_242_000, login: 'skin-access[bot]' },
			expired: false,
			permission: 'pull'
		});

		assert.deepEqual(await migrate(pool!), [26]);
		assert.deepEqual(await request(granted), {
			state: 'approved',
			gid: '201',
			reason: null,
			decided_by: 'system:migration'
		});
		assert.equal((await request(pending))?.state, 'approved');
		assert.equal(await request(bare), null, 'a link without a grant must request');

		const r = await sync();
		assert.equal(r.outcome, 'ok', r.detail ?? '');
		assert.deepEqual(r.revoked, []);
		assert.deepEqual(r.invited, []);
		assert.deepEqual(gh.writes(), []);

		// The block table's two targets: exactly one, and one row each per group.
		await assert.rejects(
			pool!.query(`INSERT INTO github_block (group_id, blocked_by) VALUES ($1, 'x')`, [
				groups[SLUG].id
			]),
			/check/
		);
		await assert.rejects(
			pool!.query(
				`INSERT INTO github_block (group_id, member_id, github_user_id, blocked_by) VALUES ($1, $2, 1, 'x')`,
				[groups[SLUG].id, bare.id]
			),
			/check/
		);
		await pool!.query(
			`INSERT INTO github_block (group_id, github_user_id, blocked_by) VALUES ($1, 9, 'x')`,
			[groups[SLUG].id]
		);
		await assert.rejects(
			pool!.query(
				`INSERT INTO github_block (group_id, github_user_id, blocked_by) VALUES ($1, 9, 'y')`,
				[groups[SLUG].id]
			),
			/duplicate key/
		);
	}
);

test(
	'F3 R3 R8: linking a GitHub account through connect and callback invites nobody',
	opts,
	async () => {
		const m = await member('linker', 301);
		const cookies = new Map<string, string>();
		const jar = {
			get: (n: string) => cookies.get(n),
			set: (n: string, v: string) => void cookies.set(n, v),
			delete: (n: string) => void cookies.delete(n)
		};
		const start = await catching(
			connect.actions.default({
				...event(SLUG, m.user, `/members/${m.id}/github/connect`, {}, m.id),
				cookies: jar
			})
		);
		assert.ok(isRedirect(start as never), `connect did not redirect: ${JSON.stringify(start)}`);
		const state = new URL((start as { location: string }).location).searchParams.get('state')!;
		oauthAccount = { id: m.gid, login: m.login };
		const back = new URL(
			`https://www.example.org/group/${SLUG}/members/${m.id}/github/callback?code=c-${m.id}&state=${state}`
		);
		const done = await catching(
			callback.load({
				params: { slug: SLUG, id: m.id },
				locals: { user: m.user },
				url: back,
				cookies: jar
			})
		);
		assert.ok(isRedirect(done as never), `callback did not link: ${JSON.stringify(done)}`);
		assert.equal(await linkedId(m), '301');

		const r = await sync();
		assert.equal(r.outcome, 'ok');
		assert.deepEqual(r.invited, []);
		assert.equal(gh.invitations.length, 0);
		assert.equal(await request(m), null);
	}
);

test(
	'F3 R4 R8: a request in confirmed mode waits, emails the operators once, and approve invites',
	opts,
	async () => {
		const m = await member('waiting', 401);
		await link(m);
		gh.created.set(401, '2014-03-01T00:00:00Z');
		const out = await own('requestRepoAccess', m);
		assert.deepEqual(out, { repoMessage: 'Requested.' });
		assert.equal((await request(m))?.state, 'requested');
		const stored = await pool!.query(
			`SELECT github_created_at FROM repo_access_request WHERE member_id = $1`,
			[m.id]
		);
		assert.equal(
			new Date(stored.rows[0].github_created_at).toISOString(),
			'2014-03-01T00:00:00.000Z'
		);

		const notices = mail.filter((x) => x.tag === 'repo-access-request');
		assert.equal(notices.length, 1);
		assert.deepEqual(notices[0].to, ['ops@example.org']);
		assert.match(notices[0].text!, new RegExp(`/group/${SLUG}/admin/repo-access`));
		// Asking again while it waits changes nothing and sends nothing.
		await own('requestRepoAccess', m);
		assert.equal(mail.filter((x) => x.tag === 'repo-access-request').length, 1);

		await sync();
		assert.ok(!invited(m), 'a waiting request was invited');

		assert.deepEqual(await adminDo('approve', await shown(m)), {
			message: 'Approved. The next sync invites them.'
		});
		await sync();
		assert.ok(invited(m), 'an approved request was not invited');
		const [approved] = await audits('repo-access.approved');
		assert.equal(approved.actor_subject, ADMIN.subject);
		assert.equal(approved.meta.githubUserId, '401');
		assert.equal(approved.meta.repo, REPO);
		assert.equal(approved.meta.self, undefined);
		assert.equal((await audits('repo-access.requested'))[0].meta.login, 'waiting');
	}
);

test(
	'F3 R4: a request whose account read fails is still made, with the creation time unknown',
	opts,
	async () => {
		const m = await member('unread', 402);
		await link(m);
		gh.failRead = 'user';
		assert.deepEqual(await own('requestRepoAccess', m), { repoMessage: 'Requested.' });
		gh.failRead = null;
		const { rows } = await pool!.query(
			`SELECT github_created_at FROM repo_access_request WHERE member_id = $1`,
			[m.id]
		);
		assert.equal(rows[0].github_created_at, null);
	}
);

test(
	'F3 R4 R8: deny does not invite; a denied member waits 30 days and an admin can still approve',
	opts,
	async () => {
		const m = await member('denied', 501);
		await link(m);
		await own('requestRepoAccess', m);
		assert.deepEqual(await adminDo('deny', { ...(await shown(m)), reason: 'Not a contributor yet' }), {
			message: 'Denied.'
		});
		await sync();
		assert.ok(!invited(m));
		assert.equal((await request(m))?.reason, 'Not a contributor yet');

		const again = await own('requestRepoAccess', m);
		assert.equal(status(again), 409);
		assert.match(
			(again as { data: { repoError: string } }).data.repoError,
			/request again on \d{4}-\d{2}-\d{2}/
		);

		// 29 days on, still waiting; 31 days on, the request is allowed.
		await pool!.query(
			`UPDATE repo_access_request SET decided_at = now() - interval '29 days' WHERE member_id = $1`,
			[m.id]
		);
		assert.equal(status(await own('requestRepoAccess', m)), 409);
		await pool!.query(
			`UPDATE repo_access_request SET decided_at = now() - interval '31 days' WHERE member_id = $1`,
			[m.id]
		);
		assert.deepEqual(await own('requestRepoAccess', m), { repoMessage: 'Requested.' });

		// An admin approves a denial at any time, with no new request.
		await adminDo('deny', await shown(m));
		assert.equal((await request(m))?.state, 'denied');
		assert.deepEqual(await adminDo('approve', await shown(m)), {
			message: 'Approved. The next sync invites them.'
		});
		await sync();
		assert.ok(invited(m));
		assert.equal((await audits('repo-access.approved')).at(-1)!.meta.previous, 'denied');
	}
);

test('F3 R4 R8: cancel and give up revoke without a cooldown', opts, async () => {
	const m = await member('withdrawer', 601);
	await link(m);
	await own('requestRepoAccess', m);
	assert.deepEqual(await own('cancelRepoAccess', m), { repoMessage: 'Request canceled.' });
	assert.equal(await request(m), null);
	assert.deepEqual(await own('requestRepoAccess', m), { repoMessage: 'Requested.' });

	await adminDo('approve', await shown(m));
	await sync();
	assert.ok(invited(m));
	const out = await own('giveUpRepoAccess', m);
	assert.match((out as { repoMessage: string }).repoMessage, /Access given up/);
	await sync();
	assert.deepEqual(await revoked(), ['withdrawer']);
	assert.ok(!invited(m), 'giving up did not revoke the invitation');
	assert.deepEqual(await own('requestRepoAccess', m), { repoMessage: 'Requested.' });
	assert.equal((await audits('repo-access.request-canceled')).length, 1);
	assert.equal((await audits('repo-access.given-up')).length, 1);
});

test(
	'F3 R5: Remove access ends one approval, the sync revokes it, and the member may request again',
	opts,
	async () => {
		const m = await member('removed', 651);
		await link(m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		await sync();
		gh.accept(m.gid);
		await sync();
		assert.match(
			((await adminDo('remove', await shown(m))) as { message: string }).message,
			/Access removed/
		);
		await sync();
		assert.deepEqual(await revoked(), ['removed']);
		assert.ok(!gh.collaborators.has(m.gid));
		assert.deepEqual(await own('requestRepoAccess', m), { repoMessage: 'Requested.' });
		assert.equal((await audits('repo-access.removed'))[0].actor_subject, ADMIN.subject);
	}
);

test(
	'F3 R4 R8: reconnecting a different account drops an approval and keeps a denial; the same account keeps it',
	opts,
	async () => {
		const a = await member('switcher', 701);
		await link(a);
		await own('requestRepoAccess', a);
		await adminDo('approve', await shown(a));
		await sync();
		assert.ok(invited(a));

		assert.equal(await link(a), 'linked');
		assert.equal(
			(await request(a))?.state,
			'approved',
			'reconnecting the same account dropped the approval'
		);

		assert.equal(await link(a, 702, 'switcher-alt'), 'linked');
		assert.equal(await request(a), null, 'an approval followed the member to another account');
		await sync();
		assert.deepEqual(await revoked(), ['switcher']);
		assert.ok(!invited(a, 702), 'the new account was invited on the old approval');
		assert.equal(
			(await audits('repo-access.request-dropped'))[0].meta.reason,
			'github-reconnected'
		);

		const d = await member('denied-switcher', 711);
		await link(d);
		await own('requestRepoAccess', d);
		await adminDo('deny', await shown(d));
		await link(d, 712, 'denied-alt');
		assert.deepEqual(await request(d), {
			state: 'denied',
			gid: '711',
			reason: null,
			decided_by: ADMIN.subject
		});
		assert.equal(status(await own('requestRepoAccess', d)), 409, 'relinking escaped the cooldown');
		// The denial was for the old account, so there is nothing to approve now.
		assert.equal(status(await adminDo('approve', await shown(d))), 409);
		await sync();
		assert.ok(!invited(d, 712));

		// Disconnecting drops a waiting request too.
		const w = await member('disconnecter', 721);
		await link(w);
		await own('requestRepoAccess', w);
		await own('disconnectGithub', w);
		assert.equal(await request(w), null);
	}
);

test(
	'F3 R2 R8: confirmed to automatic approves waiting requests; automatic to confirmed removes nobody',
	opts,
	async () => {
		const early = await member('early', 801);
		const late = await member('late', 802);
		const after = await member('after', 803);
		for (const m of [early, late, after]) await link(m);
		await own('requestRepoAccess', early);
		await own('requestRepoAccess', late);
		await sync();
		assert.equal(gh.invitations.length, 0);

		assert.deepEqual(await adminDo('mode', { mode: 'automatic' }), {
			message: 'Mode set to automatic.'
		});
		assert.equal((await request(early))?.state, 'approved');
		assert.equal((await request(late))?.decided_by, 'system:repo-access');
		const approvals = await audits('repo-access.approved');
		assert.equal(approvals.length, 2);
		for (const a of approvals) {
			assert.equal(a.actor_subject, 'system:repo-access');
			assert.deepEqual(a.meta.modeChange, { from: 'confirmed', to: 'automatic' });
		}
		assert.deepEqual((await audits('repo-access.mode-changed'))[0].meta, {
			repo: REPO,
			from: 'confirmed',
			to: 'automatic'
		});
		await sync();
		assert.ok(invited(early) && invited(late));

		// In automatic mode a request is approved as it is made, and sends no email.
		assert.deepEqual(await own('requestRepoAccess', after), {
			repoMessage: 'Approved, invitation on its way.'
		});
		assert.equal((await request(after))?.decided_by, 'system:repo-access');
		assert.equal(mail.filter((x) => x.tag === 'repo-access-request').length, 2);
		await sync();
		assert.ok(invited(after));

		await adminDo('mode', { mode: 'confirmed' });
		await sync();
		assert.deepEqual(await revoked(), []);
		assert.ok(invited(early) && invited(late) && invited(after));
		const next = await member('next', 804);
		await link(next);
		await own('requestRepoAccess', next);
		assert.equal((await request(next))?.state, 'requested');
	}
);

test('F3 R2: the skin mode holds until an admin sets one, then the row wins', opts, async () => {
	const m = await member('skin-mode', 851);
	const n = await member('row-mode', 852);
	await link(m);
	await link(n);
	const cfg = { repo: REPO, group: SLUG, permission: 'pull' as const, mode: 'automatic' as const };
	const input = (x: Member) => ({
		group: groups[SLUG],
		memberId: x.id,
		owner: x.user,
		actor: { actorSubject: x.user.subject, actorEmail: null }
	});
	const sync = () => {};
	assert.deepEqual(await requestAccess(input(m), { cfg, client: null, sync }), {
		kind: 'approved'
	});
	await adminDo('mode', { mode: 'confirmed' });
	await adminDo('mode', { mode: 'automatic' });
	await adminDo('mode', { mode: 'confirmed' });
	assert.equal(
		(await requestAccess(input(n), { cfg, client: null, sync, notify: async () => {} })).kind,
		'requested'
	);
});

test(
	'F3 R6 R8: a member block unlinks, revokes, and refuses connect and callback',
	opts,
	async () => {
		const m = await member('blocked-member', 901);
		await link(m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		await sync();
		assert.ok(invited(m));

		const out = await adminDo('block', { memberId: m.id, reason: 'spam' });
		assert.match((out as { message: string }).message, /Blocked/);
		assert.equal(await linkedId(m), null);
		assert.equal(await request(m), null);
		await sync();
		assert.deepEqual(await revoked(), ['blocked-member']);
		assert.ok(!invited(m));
		const [blocked] = await audits('repo-access.blocked');
		assert.equal(blocked.meta.memberId, m.id);
		assert.equal(blocked.meta.reason, 'spam');
		assert.equal(blocked.meta.login, 'blocked-member');
	assert.equal(blocked.meta.githubUserId, '901');

		const refused = await own('requestRepoAccess', m);
		assert.equal(status(refused), 409, 'an unlinked member made a request');
		const started = await catching(
			connect.actions.default(event(SLUG, m.user, `/members/${m.id}/github/connect`, {}, m.id))
		);
		assert.ok(isActionFailure(started as never), 'connect redirected a blocked member to GitHub');
		assert.equal((started as { data: { refusal: string } }).data.refusal, REFUSALS.blocked);
		assert.equal(
			REFUSALS.blocked,
			"This GitHub account can't be linked here. Contact the site's admins."
		);
		assert.equal(await link(m, 902, 'any-account'), 'blocked');
		assert.equal(await linkedId(m), null);
	}
);

test(
	'F3 R6 R8: a GitHub-id block unlinks every member on it, revokes, and refuses that id even mid-flow',
	opts,
	async () => {
		const m = await member('blocked-id', 1001);
		const other = await member('wants-that-id', 1002);
		await link(m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		await sync();
		assert.ok(invited(m));

		assert.equal(status(await adminDo('block', { login: 'no-such-login' })), 400);
		assert.equal((await pool!.query(`SELECT 1 FROM github_block`)).rowCount, 0);

		// The other member starts the GitHub flow before the block lands.
		const cookies = new Map<string, string>();
		const jar = {
			get: (n: string) => cookies.get(n),
			set: (n: string, v: string) => void cookies.set(n, v),
			delete: (n: string) => void cookies.delete(n)
		};
		const start = await catching(
			connect.actions.default({
				...event(SLUG, other.user, `/members/${other.id}/github/connect`, {}, other.id),
				cookies: jar
			})
		);
		assert.ok(isRedirect(start as never));
		const state = new URL((start as { location: string }).location).searchParams.get('state')!;

		assert.match(
			((await adminDo('block', { login: 'Blocked-ID' })) as { message: string }).message,
			/Blocked/
		);
		assert.equal(await linkedId(m), null);
		assert.equal(await request(m), null);
		await sync();
		assert.deepEqual(await revoked(), ['blocked-id']);
		assert.equal((await audits('repo-access.blocked'))[0].meta.githubUserId, '1001');

		oauthAccount = { id: 1001, login: 'blocked-id' };
		const back = new URL(
			`https://www.example.org/group/${SLUG}/members/${other.id}/github/callback?code=c-${other.id}&state=${state}`
		);
		const done = await catching(
			callback.load({
				params: { slug: SLUG, id: other.id },
				locals: { user: other.user },
				url: back,
				cookies: jar
			})
		);
		assert.deepEqual(done, {
			refusal: REFUSALS.blocked,
			editHref: `/group/${SLUG}/members/${other.id}/edit`
		});
		assert.equal(await linkedId(other), null);
		assert.equal(await link(m), 'blocked', 'the blocked id linked back to its member');
	}
);

test('F3 R6 R8: unblock restores nothing', opts, async () => {
	const m = await member('unblocked', 1101);
	await link(m);
	await own('requestRepoAccess', m);
	await adminDo('approve', await shown(m));
	await adminDo('block', { memberId: m.id });
	await sync();
	const { rows } = await pool!.query<{ id: string }>(`SELECT id FROM github_block`);
	assert.match(
		((await adminDo('unblock', { blockId: rows[0].id })) as { message: string }).message,
		/Unblocked/
	);
	assert.equal((await audits('repo-access.unblocked')).length, 1);
	assert.equal(await linkedId(m), null);
	assert.equal(await request(m), null);
	const r = await sync();
	assert.deepEqual(r.invited, []);
	assert.ok(!invited(m));
	assert.equal(await link(m), 'linked');
	await sync();
	assert.ok(!invited(m), 'relinking after an unblock restored access');
});

test('F3 R7: an admin approving their own request is allowed and marked self', opts, async () => {
	const me = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, ident_subject, name, data)
		 VALUES ($1, $2, $3, 'admin', '{"name":"admin"}') RETURNING id`,
		[groups[SLUG].id, ADMIN.email, ADMIN.subject]
	);
	const m: Member = { id: me.rows[0].id, user: ADMIN, gid: 1201, login: 'the-admin' };
	await link(m);
	await own('requestRepoAccess', m);
	await adminDo('approve', await shown(m));
	const [a] = await audits('repo-access.approved');
	assert.equal(a.meta.self, true);
});

test('F3 R8: an admin of another group gets 403 here and 404 under their own group on every new action', opts, async () => {
	const m = await member('guarded', 1301);
	await link(m);
	await own('requestRepoAccess', m);
	// A complete form, as this group's own admin would post it.
	const fields = {
		...(await shown(m)),
		mode: 'automatic',
		login: 'guarded',
		blockId: m.id,
		reason: 'x'
	};
	for (const action of ['approve', 'deny', 'remove', 'mode', 'block', 'unblock']) {
		const out = await catching(adminDo(action, fields, OTHER_ADMIN, OTHER_SLUG));
		assert.equal(status(out), 404, `${action} answered ${status(out)}`);
		const cross = await catching(adminDo(action, fields, OTHER_ADMIN, SLUG));
		assert.equal(status(cross), 403, `${action} on this group answered ${status(cross)}`);
	}
	assert.equal((await request(m))?.state, 'requested');
	assert.equal((await pool!.query(`SELECT 1 FROM github_block`)).rowCount, 0);
	assert.equal((await pool!.query(`SELECT 1 FROM repo_access_mode`)).rowCount, 0);
});

test(
	'F3 R4 R8: a member cannot request, cancel or give up on someone else’s profile',
	opts,
	async () => {
		const m = await member('target', 1401);
		const stranger = await member('stranger', 1402);
		await link(m);
		for (const action of ['requestRepoAccess', 'cancelRepoAccess', 'giveUpRepoAccess']) {
			const out = await catching(own(action, m, stranger.user));
			assert.equal(status(out), 403, `${action} answered ${status(out)}`);
			// A group admin may edit the profile but not ask on the member's behalf.
			const asAdmin = await catching(own(action, m, ADMIN));
			assert.equal(status(asAdmin), 403, `${action} as admin answered ${status(asAdmin)}`);
		}
		assert.equal(await request(m), null);
	}
);

test('F3 R4 R8: the request action is rate-limited to 10 per member per hour', opts, async () => {
	const m = await member('eager', 1501);
	await link(m);
	for (let i = 0; i < 10; i++) {
		await own('requestRepoAccess', m);
		await own('cancelRepoAccess', m);
	}
	const out = await own('requestRepoAccess', m);
	assert.equal(status(out), 429);
	assert.equal(await request(m), null);
});

test(
	'F3 R5: a decision lands only on the request and account its form showed',
	opts,
	async () => {
		const m = await member('bound', 1701);
		await link(m);
		await own('requestRepoAccess', m);
		const first = await shown(m);
		// No binding, or half of one, is refused outright.
		for (const action of ['approve', 'deny']) {
			assert.equal(status(await adminDo(action, { memberId: m.id })), 400);
			const { githubUserId: _, ...noId } = first;
			assert.equal(status(await adminDo(action, noId)), 400);
		}
		// Cancel and request again for the same account: a new incarnation, so the
		// old form is stale even though the account matches.
		await own('cancelRepoAccess', m);
		await own('requestRepoAccess', m);
		assert.equal(status(await adminDo('deny', first)), 409);
		assert.equal(status(await adminDo('approve', first)), 409);
		assert.equal((await request(m))?.state, 'requested');
		// A fresh form decides.
		assert.deepEqual(await adminDo('approve', await shown(m)), {
			message: 'Approved. The next sync invites them.'
		});
		await sync();
		assert.ok(invited(m));
		// Remove access with the approval it showed; a form from before a
		// re-approval is stale.
		const approved = await shown(m);
		await own('giveUpRepoAccess', m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		assert.equal(status(await adminDo('remove', approved)), 409);
		assert.equal((await request(m))?.state, 'approved');
		assert.match(
			((await adminDo('remove', await shown(m))) as { message: string }).message,
			/Access removed/
		);
		assert.equal(await request(m), null);
	}
);

test(
	'F3 R5: Remove access on a grant whose approval is gone only asks for the sync',
	opts,
	async () => {
		const m = await member('leftover', 1702);
		await link(m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		await sync();
		assert.ok(invited(m));
		// The approval goes without a sync running, so the grant is still there.
		await pool!.query(`DELETE FROM repo_access_request WHERE member_id = $1`, [m.id]);
		const leftover = await shown(m);
		assert.equal(leftover.requestId, '');
		// A new approval made after the page loaded is not the form's to remove.
		// Written directly: the request and approve actions would each start a
		// sync, which revokes the leftover grant before the form is posted.
		await pool!.query(
			`INSERT INTO repo_access_request (member_id, github_user_id, state, decided_at, decided_by)
			 VALUES ($1, $2, 'approved', now(), $3)`,
			[m.id, m.gid, ADMIN.subject]
		);
		assert.equal(status(await adminDo('remove', leftover)), 409);
		assert.equal((await request(m))?.state, 'approved');
		await pool!.query(`DELETE FROM repo_access_request WHERE member_id = $1`, [m.id]);
		assert.match(
			((await adminDo('remove', leftover)) as { message: string }).message,
			/next sync revokes/
		);
		await sync();
		assert.ok(!gh.collaborators.has(m.gid) && !invited(m), 'the leftover grant was not revoked');
	}
);

test('audit F3 R5: an old approval form cannot approve a replacement request for another account', opts, async () => {
  const m = await member('old-request', 1606);
  await link(m);
  await own('requestRepoAccess', m);
  const viewed = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
  assert.equal(viewed.requests[0].login, 'old-request');
  const oldForm = { memberId: viewed.requests[0].memberId };
  await link(m, 1607, 'replacement-account');
  await own('requestRepoAccess', m);
  await catching(page.actions.approve(event(SLUG, ADMIN, '/admin/repo-access', oldForm)));
  await sync();
  assert.equal(invited(m, 1607), false,
    'the admin reviewed account 1606, but the old form approved and invited account 1607');
  assert.equal((await request(m))?.state, 'requested');
});

test('audit F3 R3 R5: removing approval preserves visibility of unmanaged access', opts, async () => {
  const m = await member('unmanaged-audit', 1604);
  await link(m);
  await sync();
  await requestAccess({ group: groups[SLUG], memberId: m.id, owner: m.user,
    actor: { actorSubject: m.user.subject, actorEmail: m.user.email } },
    { cfg: { repo: REPO, group: SLUG, permission: 'pull', mode: 'automatic' },
      client: null, sync: () => {} });
  await pool!.query(`INSERT INTO repo_grant (github_user_id, login, state, repo, invited_at)
    VALUES ($1, $2, 'invited', $3, NULL)`, [m.gid, m.login, REPO]);
  gh.collaborators.set(m.gid, { id: m.gid, login: m.login, role: 'read' });
  await sync();
  const before = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
  assert.equal(before.members.find((x: { id: string }) => x.id === m.id)?.unmanaged, true);
  await adminDo('remove', { memberId: m.id });
  await sync();
  assert.equal(gh.collaborators.has(m.gid), true, 'F2 must leave unowned access alone');
  const after = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
  assert.equal(after.members.find((x: { id: string }) => x.id === m.id)?.unmanaged, true,
    'the admin must still see the access that needs removal on GitHub');
});

test('audit F3 R7: member unblock retains the account identity from the block', opts, async () => {
  const m = await member('unblock-audit', 1601);
  await link(m);
  await adminDo('block', { memberId: m.id, reason: 'review reason' });
  const { rows } = await pool!.query(`SELECT id FROM github_block WHERE member_id = $1`, [m.id]);
  await adminDo('unblock', { blockId: rows[0].id });
  const [a] = await audits('repo-access.unblocked');
  assert.equal(a.actor_subject, ADMIN.subject);
  assert.equal(a.meta.repo, REPO);
  assert.equal(a.meta.memberId, m.id);
  assert.equal(a.meta.login, m.login);
  assert.equal(a.meta.reason, 'review reason');
  assert.equal(a.meta.githubUserId, String(m.gid));
});

test('audit F3 R4 R7: dropping a request records the account login it belonged to', opts, async () => {
  const m = await member('drop-audit', 1602);
  await link(m);
  await own('requestRepoAccess', m);
  await link(m, 1603, 'drop-audit-new');
  const [a] = await audits('repo-access.request-dropped');
  assert.equal(a.meta.repo, REPO);
  assert.equal(a.meta.memberId, m.id);
  assert.equal(a.meta.githubUserId, '1602');
  assert.equal(a.meta.login, 'drop-audit');
});

test('audit F3 R8: another group admin gets 403 on every new action for the configured group', opts, async () => {
  const m = await member('cross-group-audit', 1605);
  const fields = { memberId: m.id, mode: 'automatic', login: m.login, blockId: m.id };
  const observed: Record<string, number> = {};
  for (const action of ['approve', 'deny', 'remove', 'mode', 'block', 'unblock']) {
    observed[action] = status(await catching(adminDo(action, fields, OTHER_ADMIN, SLUG)));
  }
  assert.deepEqual(observed, { approve: 403, deny: 403, remove: 403, mode: 403, block: 403, unblock: 403 });
});

test(
	'F3 R3 R5: removing the approval of unmanaged access deletes it, keeps the row, and touches GitHub not at all',
	opts,
	async () => {
		const m = await member('unmanaged-removed', 1703);
		await link(m);
		await own('requestRepoAccess', m);
		await adminDo('approve', await shown(m));
		await pool!.query(`DELETE FROM repo_grant`);
		await pool!.query(`INSERT INTO repo_grant (github_user_id, login, state, repo, invited_at)
		  VALUES ($1, $2, 'invited', $3, NULL)`, [m.gid, m.login, REPO]);
		gh.collaborators.set(m.gid, { id: m.gid, login: m.login, role: 'read' });
		await sync();
		const form = await shown(m);
		assert.notEqual(form.requestId, '');
		assert.match(
			((await adminDo('remove', form)) as { message: string }).message,
			/remove the collaborator on GitHub/
		);
		assert.equal(await request(m), null);
		await sync();
		assert.equal(gh.collaborators.has(m.gid), true);
		const after = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
		const row = after.members.find((x: { id: string }) => x.id === m.id);
		assert.equal(row?.unmanaged, true);
		assert.equal(row?.wanted, false);
		assert.equal(row?.requestId, null);
	}
);

test('audit F3 R3 R5: access kept after a role elevation remains visible for manual removal', opts, async () => {
  const m = await member('promoted-access', 1801);
  await link(m);
  await own('requestRepoAccess', m);
  await adminDo('approve', await shown(m));
  await sync();
  assert.ok(invited(m));
  gh.accept(m.gid);
  await sync();
  gh.collaborators.set(m.gid, { id: m.gid, login: m.login, role: 'write' });
  await adminDo('remove', await shown(m));
  await sync();
  assert.equal(await request(m), null);
  assert.equal(gh.collaborators.has(m.gid), true, 'F2 must leave the elevated access alone');
  const [skipped] = await audits('repo-access.revoke-skipped');
  assert.equal(skipped.meta.githubUserId, String(m.gid));
  assert.equal(skipped.meta.reason, 'role write');
  const after = await page.load(event(SLUG, ADMIN, '/admin/repo-access'));
  assert.equal(after.members.find((x: { id: string }) => x.id === m.id)?.unmanaged, true,
    'the remaining elevated access must stay visible with the manual GitHub action');
});

test('audit F3 R4 R7: blocking after relinking retains the denied request account in its deletion audit', opts, async () => {
  const m = await member('denial-original', 1802);
  await link(m);
  await own('requestRepoAccess', m);
  await adminDo('deny', { ...(await shown(m)), reason: 'Not yet' });
  await link(m, 1803, 'denial-replacement');
  assert.equal((await request(m))?.gid, '1802');
  await adminDo('block', { memberId: m.id });
  assert.equal(await request(m), null);
  const [dropped] = await audits('repo-access.request-dropped');
  assert.equal(dropped.meta.reason, 'blocked');
  assert.equal(dropped.meta.githubUserId, '1802');
  assert.equal(dropped.meta.login, 'denial-original',
    'a surviving denial must retain its own login through relinking and deletion');
});

test('audit F3 R5: removing an unmanaged approval still requests the sync after commit', opts, async () => {
  const m = await member('unmanaged-sync', 1804);
  await link(m);
  await own('requestRepoAccess', m);
  await adminDo('approve', await shown(m));
  await sync();
  await pool!.query(`DELETE FROM repo_grant`);
  await pool!.query(`INSERT INTO repo_grant (github_user_id, login, state, repo, invited_at)
    VALUES ($1, $2, 'invited', $3, NULL)`, [m.gid, m.login, REPO]);
  gh.invitations.length = 0;
  gh.collaborators.set(m.gid, { id: m.gid, login: m.login, role: 'read' });
  await sync();
  const fields = await shown(m);
  const { removeAccess } = await import('./repo-access-requests');
  const reasons: string[] = [];
  const out = await removeAccess({
    group: groups[SLUG], memberId: m.id, user: ADMIN,
    actor: { actorSubject: ADMIN.subject, actorEmail: ADMIN.email },
    githubUserId: fields.githubUserId, requestId: fields.requestId
  }, { sync: (reason) => reasons.push(reason) });
  assert.equal(out, 'unmanaged');
  assert.equal(await request(m), null);
  assert.deepEqual(reasons, ['repo-access-removed'],
    'deleting an approval must request a sync even when the access is unmanaged');
});
