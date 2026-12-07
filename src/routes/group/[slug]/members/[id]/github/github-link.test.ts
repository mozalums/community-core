import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { beforeEach, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isActionFailure, isHttpError, isRedirect } from '@sveltejs/kit';
import { compile } from 'svelte/compiler';
import { loadSkinDir, skinDir, skinModuleSource } from '../../../../../../lib/skin/load';

// GitHub linking with the skin's `github_link` block present, from the connect
// action through GitHub's two endpoints to the member row, the edit page and
// the profile. GitHub is a fake answering the two URLs the flow calls; any
// other fetch fails the test, so nothing here reaches the network. Postgres is
// an in-memory member table that understands the store's statements, so a
// refusal can be shown to have changed nothing.

const loaded = loadSkinDir(skinDir());
const on = { ...loaded, skin: { ...loaded.skin, github_link: {} } };
process.env.GITHUB_OAUTH_CLIENT_ID = 'Iv1.testclient';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'test-client-secret';

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$skin/skin.yaml': ${JSON.stringify(skinModuleSource(on))},
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;',
    '$app/forms': 'export const enhance = () => ({ destroy() {} });',
    '$app/stores': 'export const page = { subscribe(run) { run({ url: new URL("http://localhost/group/example/members/m1") }); return () => {}; } };'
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

const GROUP = { id: '00000000-0000-4000-8000-0000000000g1', slug: 'example', name: 'Example' };
const ADA_ID = '00000000-0000-4000-8000-0000000000a1';
const BOB_ID = '00000000-0000-4000-8000-0000000000b1';
const ADA = { email: 'ada@example.org', subject: 'email:ada@example.org' };
const BOB = { email: 'bob@example.org', subject: 'email:bob@example.org' };
const member = (id: string, who: typeof ADA, links: unknown[] = []) => ({
	id,
	groupId: GROUP.id,
	email: who.email,
	identSubject: who.subject,
	name: who.email,
	city: null,
	status: 'active',
	username: null,
	data: { name: who.email, links },
	privateData: {}
});
let MEMBERS: Record<string, ReturnType<typeof member>> = {};

// The member table's GitHub columns, and what the store wrote.
type Row = { group_id: string; github_user_id: string | null; github_login: string | null };
let rows: Record<string, Row> = {};
let audits: unknown[][] = [];
let statements: unknown[] = [];
const lines: unknown[] = [];

function run(text: string, values: unknown[] = []) {
	statements.push({ text, values });
	const v = values as string[];
	if (/INSERT INTO audit_event/.test(text)) {
		audits.push(values);
		return { rows: [], rowCount: 1 };
	}
	if (/SELECT github_login FROM member WHERE id = \$1 AND github_user_id IS NOT NULL/.test(text)) {
		const r = rows[v[0]];
		return r?.github_user_id
			? { rows: [{ github_login: r.github_login }], rowCount: 1 }
			: { rows: [], rowCount: 0 };
	}
	if (/SELECT github_login, github_user_id::text AS github_user_id, ident_subject, email FROM member[\s\S]*status = 'active' FOR UPDATE/.test(text)) {
		const m = MEMBERS[v[1]];
		return m
			? {
					rows: [
						{
							github_login: rows[v[1]]?.github_login ?? null,
							github_user_id: rows[v[1]]?.github_user_id ?? null,
							ident_subject: m.identSubject,
							email: m.email
						}
					],
					rowCount: 1
				}
			: { rows: [], rowCount: 0 };
	}
	if (
		/SELECT 1 FROM member WHERE group_id = \$1 AND github_user_id = \$2 AND id <> \$3/.test(text)
	) {
		const n = Object.entries(rows).filter(
			([id, r]) => r.group_id === v[0] && r.github_user_id === v[1] && id !== v[2]
		).length;
		return { rows: [], rowCount: n };
	}
	if (/UPDATE member SET github_user_id = \$3, github_login = \$4/.test(text)) {
		rows[v[1]] = { ...rows[v[1]], github_user_id: v[2], github_login: v[3] };
		return { rows: [], rowCount: 1 };
	}
	if (/UPDATE member SET github_user_id = NULL, github_login = NULL/.test(text)) {
		rows[v[1]] = { ...rows[v[1]], github_user_id: null, github_login: null };
		return { rows: [], rowCount: 1 };
	}
	return { rows: [], rowCount: 0 };
}

mock.module('$lib/server/postgres', {
	namedExports: {
		query: async (text: string, values?: unknown[]) => run(text, values),
		withTransaction: async (fn: (c: { query: typeof run }) => Promise<unknown>) => {
			const snapshot = structuredClone({ rows, audits });
			try {
				return await fn({ query: async (t: string, v?: unknown[]) => run(t, v) } as never);
			} catch (e) {
				({ rows, audits } = snapshot);
				throw e;
			}
		}
	}
});

const counters = new Map<string, number>();
const keys = new Set<string>();
mock.module('$lib/server/redis', {
	namedExports: {
		redis: {
			incrExpire: async (key: string) => {
				counters.set(key, (counters.get(key) ?? 0) + 1);
				return counters.get(key);
			},
			set: async (key: string, _v: unknown, opts?: { nx?: boolean }) => {
				if (opts?.nx && keys.has(key)) return null;
				keys.add(key);
				return 'OK';
			}
		}
	}
});
mock.module('$lib/server/groups', {
	namedExports: {
		getGroupBySlug: async (slug: string) => (slug === GROUP.slug ? GROUP : null),
		resolveGroupAdmin: async () => false
	}
});
mock.module('$lib/server/members', {
	namedExports: {
		// As members.ts reads it: the row's login rides on the single-profile read.
		getMemberById: async (_g: string, ref: string) =>
			MEMBERS[ref]
				? { ...structuredClone(MEMBERS[ref]), githubLogin: rows[ref]?.github_login ?? null }
				: null,
		canEditMember: (
			m: { identSubject: string | null },
			user: { subject: string } | null | undefined,
			admin: boolean
		) => admin || (!!user && m.identSubject === user.subject)
	}
});
mock.module('$lib/server/avatars', {
	namedExports: { avatarIdFor: async () => null, deleteAvatar: async () => {} }
});
const record = (level: string) => (event: string, ctx?: unknown) =>
	lines.push({ level, event, ctx });
mock.module('$lib/server/log', {
	namedExports: {
		log: {
			debug: record('debug'),
			info: record('info'),
			warn: record('warn'),
			error: record('error')
		}
	}
});

// GitHub: an account approves on the authorize page, which mints a code tied
// to the PKCE challenge; the token endpoint spends the code once.
type Account = { id: number; login: string };
const issued: string[] = [];
const fetched: { url: string; init: RequestInit }[] = [];
let codes = new Map<
	string,
	{ account: Account; challenge: string; redirectUri: string; spent: boolean }
>();
let githubDown = false;
const tokens = new Map<string, Account>();
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
	const url = String(input instanceof Request ? input.url : input);
	fetched.push({ url, init });
	assert.ok(init.signal instanceof AbortSignal, `${url} was fetched with no timeout`);
	if (githubDown) throw new TypeError('fetch failed');
	if (url === 'https://github.com/login/oauth/access_token') {
		assert.equal(init.method, 'POST');
		const form = new URLSearchParams(String(init.body));
		assert.equal(form.get('client_id'), 'Iv1.testclient');
		assert.equal(form.get('client_secret'), 'test-client-secret');
		const grant = codes.get(form.get('code') ?? '');
		if (!grant || grant.spent) return json({ error: 'bad_verification_code' });
		grant.spent = true;
		const challenge = crypto
			.createHash('sha256')
			.update(form.get('code_verifier') ?? '')
			.digest('base64url');
		assert.equal(challenge, grant.challenge, 'the verifier does not answer the challenge');
		assert.equal(form.get('redirect_uri'), grant.redirectUri);
		const token = `gho_${crypto.randomBytes(12).toString('hex')}`;
		issued.push(token);
		tokens.set(token, grant.account);
		return json({ access_token: token, token_type: 'bearer', scope: '' });
	}
	if (url === 'https://api.github.com/user') {
		const auth = new Headers(init.headers).get('authorization') ?? '';
		const account = tokens.get(auth.replace(/^Bearer /, ''));
		return account ? json({ id: account.id, login: account.login, name: 'x' }) : json({}, 401);
	}
	throw new Error(`a test reached for the network: ${url}`);
}) as typeof fetch;

function approve(authorizeUrl: string, account: Account) {
	const at = new URL(authorizeUrl);
	const code = crypto.randomBytes(10).toString('hex');
	codes.set(code, {
		account,
		challenge: at.searchParams.get('code_challenge')!,
		redirectUri: at.searchParams.get('redirect_uri')!,
		spent: false
	});
	return {
		code,
		state: at.searchParams.get('state')!,
		redirectUri: at.searchParams.get('redirect_uri')!
	};
}

type Jar = ReturnType<typeof jar>;
function jar() {
	const values = new Map<string, string>();
	const set: { name: string; value: string; opts: Record<string, unknown> }[] = [];
	return {
		values,
		set,
		get: (name: string) => values.get(name),
		getAll: () => [...values].map(([name, value]) => ({ name, value })),
		setCookie(name: string, value: string, opts: Record<string, unknown>) {
			set.push({ name, value, opts });
			values.set(name, value);
		},
		delete(name: string) {
			values.delete(name);
		}
	};
}
const cookiesOf = (j: Jar) => ({
	get: j.get,
	getAll: j.getAll,
	set: j.setCookie,
	delete: j.delete
});

const source = (p: string) => pathToFileURL(resolve(p)).href;
const DIR = 'src/routes/group/[slug]/members/[id]';
const connectRoute = await import(source(`${DIR}/github/connect/+page.server.ts`));
const callbackRoute = await import(source(`${DIR}/github/callback/+page.server.ts`));
const editRoute = await import(source(`${DIR}/edit/+page.server.ts`));
const profileRoute = await import(source(`${DIR}/+page.server.ts`));
const { REFUSALS, flowCookie } = await import(source('src/lib/server/github-link.ts'));
const { CONNECT_MAX } = await import(source('src/lib/server/github-oauth.ts'));
const FLOW_COOKIE_NAME = flowCookie(false).name;
const { render } = await import('svelte/server');
const { default: ProfilePage } = await import(source(`${DIR}/+page.svelte`));
const { default: CallbackPage } = await import(source(`${DIR}/github/callback/+page.svelte`));

const ORIGIN = 'https://www.example.org';
const event = (id: string, user: typeof ADA | null, path: string, j: Jar) =>
	({
		params: { slug: GROUP.slug, id },
		locals: { user, session: null, sessionId: user ? 'sid' : null },
		url: new URL(`${ORIGIN}${path}`),
		cookies: cookiesOf(j),
		request: new Request(`${ORIGIN}${path}`, { method: 'POST' })
	}) as never;

async function outcome<T>(run: () => Promise<T>): Promise<T | { thrown: unknown }> {
	try {
		return await run();
	} catch (e) {
		return { thrown: e };
	}
}

async function connect(id: string, user: typeof ADA, j: Jar = jar()) {
	const out = await outcome(() =>
		connectRoute.actions.default(event(id, user, `/group/example/members/${id}/github/connect`, j))
	);
	return { out, j };
}

async function startedFor(id: string, user: typeof ADA, account: Account) {
	const { out, j } = await connect(id, user);
	const thrown = (out as { thrown: unknown }).thrown;
	assert.ok(isRedirect(thrown), `connect did not redirect: ${JSON.stringify(out)}`);
	return { j, ...approve(thrown.location, account) };
}

async function callback(id: string, user: typeof ADA | null, query: string, j: Jar) {
	const path = `/group/example/members/${id}/github/callback?${query}`;
	return outcome(() => callbackRoute.load(event(id, user, path, j)));
}

const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const state = () => structuredClone({ rows, audits: audits.length });

beforeEach(() => {
	MEMBERS = { [ADA_ID]: member(ADA_ID, ADA), [BOB_ID]: member(BOB_ID, BOB) };
	rows = {
		[ADA_ID]: { group_id: GROUP.id, github_user_id: null, github_login: null },
		[BOB_ID]: { group_id: GROUP.id, github_user_id: null, github_login: null }
	};
	audits = [];
	statements = [];
	codes = new Map();
	counters.clear();
	githubDown = false;
});

function noTokenAnywhere() {
	const everything = JSON.stringify({ statements, audits, lines, rows });
	for (const token of issued) assert.ok(!everything.includes(token), 'an access token was kept');
}

test('R3: connect redirects to GitHub with a random state, a PKCE S256 challenge and no scope', async () => {
	const { out, j } = await connect(ADA_ID, ADA);
	const thrown = (out as { thrown: unknown }).thrown;
	assert.ok(isRedirect(thrown) && thrown.status === 303);
	const at = new URL(thrown.location);
	assert.equal(at.origin + at.pathname, 'https://github.com/login/oauth/authorize');
	assert.equal(at.searchParams.get('client_id'), 'Iv1.testclient');
	assert.equal(at.searchParams.has('scope'), false, 'the flow asked for a scope');
	assert.equal(at.searchParams.get('code_challenge_method'), 'S256');
	assert.equal(
		at.searchParams.get('redirect_uri'),
		`${ORIGIN}/group/example/members/${ADA_ID}/github/callback`
	);
	assert.match(at.searchParams.get('state')!, /^[A-Za-z0-9_-]{43}$/);
	const again = new URL(
		((await connect(ADA_ID, ADA)).out as { thrown: { location: string } }).thrown.location
	);
	assert.notEqual(again.searchParams.get('state'), at.searchParams.get('state'));

	assert.equal(j.set.length, 1);
	const [cookie] = j.set;
	assert.equal(cookie.name, '__Host-github_link_flow');
	assert.equal(cookie.name, FLOW_COOKIE_NAME);
	assert.deepEqual(cookie.opts, {
		path: '/',
		httpOnly: true,
		secure: true,
		sameSite: 'lax',
		maxAge: 600
	});
	assert.ok(!('domain' in cookie.opts), 'the flow cookie is not host-only');
	// Dev serves plain http, where a __Host- cookie cannot be set.
	assert.deepEqual(flowCookie(true), {
		name: 'github_link_flow',
		options: { path: '/', httpOnly: true, secure: false, sameSite: 'lax', maxAge: 600 }
	});
	const flow = JSON.parse(Buffer.from(cookie.value, 'base64url').toString());
	assert.equal(flow.state, at.searchParams.get('state'));
	assert.equal(
		crypto.createHash('sha256').update(flow.verifier).digest('base64url'),
		at.searchParams.get('code_challenge')
	);
});

test('R3: a member cannot start the flow for another member’s row', async () => {
	const { out, j } = await connect(ADA_ID, BOB);
	const thrown = (out as { thrown: unknown }).thrown;
	assert.ok(isHttpError(thrown) && thrown.status === 403, JSON.stringify(out));
	assert.equal(j.set.length, 0);
});

test('R4: connect start is rate-limited per member', async () => {
	for (let i = 0; i < CONNECT_MAX; i++) {
		const { out } = await connect(ADA_ID, ADA);
		assert.ok(isRedirect((out as { thrown: unknown }).thrown), `attempt ${i + 1}`);
	}
	const { out, j } = await connect(ADA_ID, ADA);
	assert.ok(isActionFailure(out) && out.status === 429, JSON.stringify(out));
	assert.equal(
		(out as unknown as { data: { refusal: string } }).data.refusal,
		REFUSALS['rate-limited']
	);
	assert.equal(j.set.length, 0, 'a refused start still set a flow cookie');
	// The cap is the member's own: another member starts as usual.
	assert.ok(isRedirect(((await connect(BOB_ID, BOB)).out as { thrown: unknown }).thrown));
});

test('R3 R5: the callback stores id and login, redirects through safeLocalPath and keeps no token', async () => {
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 583231, login: 'OctoCat' });
	const out = await callback(ADA_ID, ADA, qs({ code, state: s }), j);
	const thrown = (out as { thrown: unknown }).thrown;
	assert.ok(isRedirect(thrown) && thrown.status === 303, JSON.stringify(out));
	assert.equal(thrown.location, `/group/example/members/${ADA_ID}/edit`);
	assert.deepEqual(rows[ADA_ID], {
		group_id: GROUP.id,
		github_user_id: '583231',
		github_login: 'OctoCat'
	});
	assert.equal(j.values.has(FLOW_COOKIE_NAME), false, 'the flow cookie outlived the callback');
	assert.deepEqual(
		fetched.slice(-2).map((f) => f.url),
		['https://github.com/login/oauth/access_token', 'https://api.github.com/user']
	);

	assert.equal(audits.length, 1);
	const [category, action, actorSubject, , groupId, , , , targetId, before, after] =
		audits[0] as string[];
	assert.deepEqual(
		[category, action, actorSubject, groupId, targetId],
		['authz', 'member.github-connected', ADA.subject, GROUP.id, ADA_ID]
	);
	assert.equal(before, null);
	assert.deepEqual(JSON.parse(after), { githubLogin: 'OctoCat' });
	noTokenAnywhere();
});

test('R5: a reconnect replaces the login and audits both', async () => {
	const first = await startedFor(ADA_ID, ADA, { id: 583231, login: 'OctoCat' });
	await callback(ADA_ID, ADA, qs({ code: first.code, state: first.state }), first.j);
	const second = await startedFor(ADA_ID, ADA, { id: 583231, login: 'octo-renamed' });
	await callback(ADA_ID, ADA, qs({ code: second.code, state: second.state }), second.j);
	assert.equal(rows[ADA_ID].github_login, 'octo-renamed');
	const last = audits.at(-1) as string[];
	assert.equal(last[1], 'member.github-reconnected');
	assert.deepEqual(JSON.parse(last[9]), { githubLogin: 'OctoCat' });
	assert.deepEqual(JSON.parse(last[10]), { githubLogin: 'octo-renamed' });
	noTokenAnywhere();
});

async function refused(reason: string, out: unknown, before: ReturnType<typeof state>) {
	const data = out as { refusal?: string; editHref?: string | null };
	assert.equal(data.refusal, REFUSALS[reason as keyof typeof REFUSALS], JSON.stringify(out));
	assert.doesNotMatch(data.refusal!, /[<>{}]/, 'the refusal is not a plain sentence');
	assert.deepEqual(state(), before, `the ${reason} refusal changed something`);
	const html = render(CallbackPage, { props: { data } as never }).body;
	assert.ok(html.includes(data.refusal!), 'the callback page does not show the sentence');
}

test('R4: a callback with no state changes nothing and says why', async () => {
	const { j, code } = await startedFor(ADA_ID, ADA, { id: 1, login: 'a' });
	const before = state();
	await refused('state', await callback(ADA_ID, ADA, qs({ code }), j), before);
});

test('R4: a callback whose state does not match the cookie changes nothing and says why', async () => {
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 1, login: 'a' });
	const before = state();
	const forged = s.slice(0, -2) + (s.endsWith('AA') ? 'BB' : 'AA');
	await refused('state', await callback(ADA_ID, ADA, qs({ code, state: forged }), j), before);
	// Nor does a state with no flow cookie at all, as in another browser.
	await refused('state', await callback(ADA_ID, ADA, qs({ code, state: s }), jar()), before);
});

test('R4: a reused code changes nothing and says why', async () => {
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 77, login: 'first' });
	const saved = new Map(j.values);
	await callback(ADA_ID, ADA, qs({ code, state: s }), j);
	rows[ADA_ID] = { group_id: GROUP.id, github_user_id: null, github_login: null };
	audits = [];
	const before = state();
	const calls = fetched.length;
	// The replay carries the original cookie, as a captured request would.
	const replay = jar();
	for (const [k, v] of saved) replay.values.set(k, v);
	await refused('reused', await callback(ADA_ID, ADA, qs({ code, state: s }), replay), before);
	assert.equal(fetched.length, calls, 'a spent code went to GitHub again');
});

test('R4: a code GitHub reports as already used changes nothing and says why', async () => {
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 78, login: 'x' });
	codes.get(code)!.spent = true;
	const before = state();
	await refused('reused', await callback(ADA_ID, ADA, qs({ code, state: s }), j), before);
});

test('R4: a callback from anyone but the row’s own member changes nothing and says why', async () => {
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 5, login: 'ada-gh' });
	const before = state();
	const out = await callback(ADA_ID, BOB, qs({ code, state: s }), j);
	await refused('not-yours', out, before);
	assert.equal((out as { editHref: unknown }).editHref, null);
	const guest = await startedFor(ADA_ID, ADA, { id: 5, login: 'ada-gh' });
	await refused(
		'not-yours',
		await callback(ADA_ID, null, qs({ code: guest.code, state: guest.state }), guest.j),
		before
	);
	// Bob's own flow, finished at Ada's callback, is refused as not Ada's flow.
	const bobs = await startedFor(BOB_ID, BOB, { id: 6, login: 'bob-gh' });
	MEMBERS[ADA_ID] = { ...MEMBERS[ADA_ID], identSubject: BOB.subject };
	await refused(
		'state',
		await callback(ADA_ID, BOB, qs({ code: bobs.code, state: bobs.state }), bobs.j),
		before
	);
	assert.equal(codes.get(bobs.code)!.spent, false, 'a refused flow spent its code at GitHub');
});

test('R4: a callback for a member id that does not exist answers as not yours, not 404', async () => {
	const { j, code, state: s } = await startedFor(BOB_ID, BOB, { id: 6, login: 'bob-gh' });
	const before = state();
	const out = await callback('00000000-0000-4000-8000-000000000000', BOB, qs({ code, state: s }), j);
	await refused('not-yours', out, before);
	assert.equal((out as { editHref: unknown }).editHref, null);
	assert.equal(codes.get(code)!.spent, false, 'a refused flow spent its code at GitHub');
});

test('R4: an account already linked to another member of the group changes nothing and says why', async () => {
	const ada = await startedFor(ADA_ID, ADA, { id: 4242, login: 'shared' });
	await callback(ADA_ID, ADA, qs({ code: ada.code, state: ada.state }), ada.j);
	const before = state();
	const bob = await startedFor(BOB_ID, BOB, { id: 4242, login: 'shared' });
	await refused(
		'taken',
		await callback(BOB_ID, BOB, qs({ code: bob.code, state: bob.state }), bob.j),
		before
	);
});

test('R4: a GitHub refusal or an unreachable GitHub changes nothing and says why', async () => {
	const denied = await startedFor(ADA_ID, ADA, { id: 9, login: 'n' });
	const before = state();
	await refused(
		'denied',
		await callback(ADA_ID, ADA, qs({ error: 'access_denied', state: denied.state }), denied.j),
		before
	);
	const down = await startedFor(ADA_ID, ADA, { id: 9, login: 'n' });
	githubDown = true;
	await refused(
		'github',
		await callback(ADA_ID, ADA, qs({ code: down.code, state: down.state }), down.j),
		before
	);
});

const editLoad = (id: string, user: typeof ADA) =>
	editRoute.load(event(id, user, `/group/example/members/${id}/edit`, jar()));

test('R5: the edit page shows Not connected, then the login, and Disconnect clears both columns', async () => {
	assert.deepEqual((await editLoad(ADA_ID, ADA)).github, { login: null });
	const { j, code, state: s } = await startedFor(ADA_ID, ADA, { id: 31337, login: 'OctoCat' });
	await callback(ADA_ID, ADA, qs({ code, state: s }), j);
	assert.deepEqual((await editLoad(ADA_ID, ADA)).github, { login: 'OctoCat' });

	const out = await editRoute.actions.disconnectGithub(
		event(ADA_ID, ADA, `/group/example/members/${ADA_ID}/edit`, jar())
	);
	assert.deepEqual(out, { githubDisconnected: true });
	assert.deepEqual(rows[ADA_ID], { group_id: GROUP.id, github_user_id: null, github_login: null });
	const last = audits.at(-1) as string[];
	assert.equal(last[1], 'member.github-disconnected');
	assert.deepEqual(JSON.parse(last[9]), { githubLogin: 'OctoCat' });
	assert.equal(last[10], null);
	assert.deepEqual((await editLoad(ADA_ID, ADA)).github, { login: null });
	noTokenAnywhere();
});

test('R5: only the member can disconnect', async () => {
	rows[ADA_ID] = { group_id: GROUP.id, github_user_id: '1', github_login: 'ada' };
	const out = await outcome(() =>
		editRoute.actions.disconnectGithub(
			event(ADA_ID, BOB, `/group/example/members/${ADA_ID}/edit`, jar())
		)
	);
	assert.ok(isHttpError((out as { thrown: unknown }).thrown));
	assert.equal(rows[ADA_ID].github_login, 'ada');
});

async function profileWith(handle: string, linked: string | null) {
	MEMBERS[ADA_ID] = member(ADA_ID, ADA, [
		{ site: 'github', handle },
		{ site: 'linkedin', handle: 'ada-l' }
	]);
	rows[ADA_ID] = { group_id: GROUP.id, github_user_id: linked ? '1' : null, github_login: linked };
	const data = await profileRoute.load({
		params: { slug: GROUP.slug, id: ADA_ID },
		locals: { user: null },
		parent: async () => ({ isGroupAdmin: false }),
		url: new URL(`${ORIGIN}/group/example/members/${ADA_ID}`)
	} as never);
	const links = data.profile.details.find((d: { key: string }) => d.key === 'links').links;
	const html = render(ProfilePage, {
		props: { data: { ...data, group: GROUP, canEdit: false } } as never
	}).body;
	return { links, html };
}

test('R6: a github link matching the linked login, in any case, shows as verified with a label', async () => {
	const { links, html } = await profileWith('octocat', 'OctoCat');
	assert.equal(links[0].verified, true);
	assert.equal('verified' in links[1], false);
	assert.match(html, /aria-label="Verified: this member connected this GitHub account"/);
	assert.equal(html.match(/✓ verified/g)?.length, 1);
});

test('R6: a github link that does not match renders as it does today', async () => {
	for (const linked of ['someone-else', null]) {
		const { links, html } = await profileWith('octocat', linked);
		assert.deepEqual(links[0], {
			site: 'github',
			handle: 'octocat',
			label: 'GitHub',
			icon: 'github',
			href: 'https://github.com/octocat'
		});
		assert.doesNotMatch(html, /verified/i, String(linked));
	}
});


test('F1 review R4: a guest callback reaches its plain refusal through the hooks', async () => {
  mock.module('$lib/server/schema', { namedExports: { ensureSchema: async () => {} } });
  mock.module('$lib/server/audit', { namedExports: { startAuditPruner: () => {} } });
  const { handle } = await import(source('src/hooks.server.ts'));
  const { with_request_store } = await import(source('node_modules/@sveltejs/kit/src/exports/internal/server.js'));
  const path = `/group/example/members/${ADA_ID}/github/callback?code=c&state=s`;
  const e = event(ADA_ID, null, path, jar()) as unknown as Record<string, unknown>;
  e.request = new Request(`${ORIGIN}${path}`);
  e.route = { id: '/group/[slug]/members/[id]/github/callback' };
  const trace = { tracing: { record_span: ({ fn }: { fn: (s: object) => unknown }) => fn({}) } };
  const before = state();
  const result = await outcome(() => with_request_store({ event: e, state: trace } as never, () =>
    handle({ event: e, resolve: async () => {
      const data = await callbackRoute.load(e as never);
      return new Response(render(CallbackPage, { props: { data } as never }).body);
    }} as never)
  ));
  assert.ok(result instanceof Response, `callback did not render: ${JSON.stringify(result)}`);
  assert.ok((await result.text()).includes(REFUSALS['not-yours']));
  assert.deepEqual(state(), before);
});
