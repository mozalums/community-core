import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';

// The bearer-token API and Admin > API tokens against a real Postgres: the
// token table, the hash lookup, the group check, the request decisions and
// the audit rows are all real. Mail, Redis sessions and the rate-limit counter
// are stubs that record what they were asked to do.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;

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
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });

const mail: string[] = [];
mock.module('$lib/server/email', {
	namedExports: {
		sendMembershipApprovedEmail: async (o: { to: string }) => void mail.push(o.to)
	}
});
const revoked: string[] = [];
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteUserSessions: async (subject: string) => {
			revoked.push(subject);
			return 1;
		}
	}
});
const limiter = { keys: [] as string[], limited: false };
mock.module('$lib/server/rate-limit', {
	namedExports: {
		rateLimitKey: (bucket: string, id: string) => `test:${bucket}:${id}`,
		hashId: (v: string) => v,
		rateLimited: async (key: string) => {
			limiter.keys.push(key);
			return limiter.limited;
		}
	}
});
mock.module('$lib/server/audit', {
	namedExports: {
		actorOf: (u: { subject?: string; email?: string } | null) => ({
			actorSubject: u?.subject ?? null,
			actorEmail: u?.email ?? null
		})
	}
});

// The logger writes through console; everything it emits is kept here so the
// plaintext can be looked for in it.
const logged: string[] = [];
for (const k of ['log', 'error'] as const) {
	console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
}

const { migrate } = await import('./migrations');
const { createApiToken, revokeApiToken, hashSecret } = await import('./api-tokens');
const { submitRequest, requestData } = await import('./requests');

type Handler = (event: unknown) => Promise<Response>;
const ROUTES = '../../routes/api/v1/groups/[slug]/';
const route = async (p: string) =>
	(await import(`${ROUTES}${p}/+server.ts`)) as Record<string, Handler>;
const membersRoute = await route('members');
const memberRoute = await route('members/[id]');
const requestsRoute = await route('requests');
const approveRoute = await route('requests/[id]/approve');
const denyRoute = await route('requests/[id]/deny');
const page = (await import('../../routes/group/[slug]/admin/api-tokens/+page.server.ts')) as {
	load: (e: unknown) => Promise<{ tokens: { id: string; name: string; revokedAt: Date | null }[] }>;
	actions: Record<string, (e: unknown) => Promise<unknown>>;
};
const requestsPage = (await import('../../routes/group/[slug]/admin/requests/+page.server.ts')) as {
	actions: Record<string, (e: unknown) => Promise<unknown>>;
};

const user = (local: string) => ({
	id: `u-${local}`,
	subject: `email:${local}@example.org`,
	email: `${local}@example.org`,
	name: local,
	image: ''
});
const ADMIN = user('api-admin');
const MOD = user('api-mod');
const GROUP = { id: '', slug: 'api-pg', name: 'API PG' };
const OTHER = { id: '', slug: 'api-pg-other', name: 'API PG Other' };

let readToken = '';
let writeToken = '';
let writeTokenId = '';
let revokedToken = '';
let otherToken = '';

async function upsertGroup(g: typeof GROUP) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $2)
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
		[g.slug, g.name]
	);
	g.id = rows[0].id;
}

before(async () => {
	if (!pool) return;
	await migrate(pool);
	await upsertGroup(GROUP);
	await upsertGroup(OTHER);
	for (const g of [GROUP, OTHER]) {
		await pool.query('DELETE FROM api_token WHERE group_id = $1', [g.id]);
	}
	await pool.query('DELETE FROM group_admin WHERE group_id = $1', [GROUP.id]);
	await pool.query(
		`INSERT INTO group_admin (group_id, ident_subject, email, role)
		 VALUES ($1, $2, $3, 'admin'), ($1, $4, $5, 'moderator')`,
		[GROUP.id, ADMIN.subject, ADMIN.email, MOD.subject, MOD.email]
	);
	const actor = { actorSubject: ADMIN.subject, actorEmail: ADMIN.email };
	readToken = (await createApiToken(GROUP, { name: 'reader', level: 'read' }, actor)).plaintext;
	const w = await createApiToken(GROUP, { name: 'writer', level: 'read-write' }, actor);
	writeToken = w.plaintext;
	writeTokenId = w.token.id;
	const r = await createApiToken(GROUP, { name: 'gone', level: 'read-write' }, actor);
	revokedToken = r.plaintext;
	await revokeApiToken(GROUP, r.token.id, actor);
	otherToken = (await createApiToken(OTHER, { name: 'elsewhere', level: 'read-write' }, actor))
		.plaintext;
});

beforeEach(async () => {
	mail.length = 0;
	revoked.length = 0;
	limiter.keys.length = 0;
	limiter.limited = false;
	if (!pool) return;
	await pool.query('DELETE FROM access_request WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM member WHERE group_id = $1', [GROUP.id]);
});

after(async () => {
	await pool?.end();
});

// A signed-in admin's browser: the session cookie, and the user the session
// hook would have put on locals. Neither may count for anything here.
const SESSION = { cookie: 'community_session=sid-admin' };
const LOCALS = { user: ADMIN, session: { user: ADMIN }, sessionId: 'sid-admin' };

type Cred = 'read' | 'write' | 'revoked' | 'other-group' | 'none' | 'session-only';
function headers(cred: Cred): Record<string, string> {
	const bearer: Record<Cred, string | null> = {
		read: readToken,
		write: writeToken,
		revoked: revokedToken,
		'other-group': otherToken,
		none: null,
		'session-only': null
	};
	const t = bearer[cred];
	return {
		...(t ? { authorization: `Bearer ${t}` } : {}),
		...(cred === 'session-only' ? SESSION : {})
	};
}

function call(
	handler: Handler,
	path: string,
	opts: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
		params?: Record<string, string>;
		slug?: string;
	} = {}
) {
	const u = new URL(`https://example.org/api/v1/groups/${opts.slug ?? GROUP.slug}/${path}`);
	return handler({
		request: new Request(u, {
			method: opts.method ?? 'GET',
			headers: opts.headers ?? {},
			body: opts.body
		}),
		params: { slug: opts.slug ?? GROUP.slug, ...(opts.params ?? {}) },
		url: u,
		locals: LOCALS
	});
}

async function addMember(email: string, name: string, city: string | null = null) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, city, data, private_data, status)
		 VALUES ($1, $2, $3, $4, '{"bio":"public bit"}'::jsonb, '{"phone":"555 0100"}'::jsonb, 'active')
		 RETURNING id`,
		[GROUP.id, email, name, city]
	);
	return rows[0].id;
}

async function pending(email: string): Promise<string> {
	const data = requestData(email, { name: 'Ada Lovelace' }, {});
	return (
		await submitRequest(
			GROUP as Parameters<typeof submitRequest>[0],
			{ email, subject: `email:${email}` },
			data,
			'Ada Lovelace'
		)
	).id;
}

const UNAUTHORIZED = { error: 'unauthorized' };

// ---------------------------------------------------------------------------
// The table and the token
// ---------------------------------------------------------------------------

test(
	'pg: migration 33 is the newest and creates api_token with its scope check',
	opts,
	async () => {
		const { MIGRATIONS } = await import('./migrations');
		assert.equal(Math.max(...MIGRATIONS.map((m) => m.version)), 33);
		const { rows } = await pool!.query<{ column_name: string; data_type: string }>(
			`SELECT column_name, data_type FROM information_schema.columns
		  WHERE table_name = 'api_token' ORDER BY column_name`
		);
		assert.deepEqual(
			rows.map((r) => r.column_name),
			[
				'created_at',
				'created_by',
				'group_id',
				'id',
				'last_used_at',
				'name',
				'revoked_at',
				'scopes',
				'secret_hash'
			]
		);
		for (const bad of [`'{}'`, `'{admin}'`, `'{read,delete}'`]) {
			await assert.rejects(
				pool!.query(
					`INSERT INTO api_token (group_id, name, secret_hash, scopes)
				 VALUES ($1, 'x', gen_random_bytes(32), ${bad}::text[])`,
					[GROUP.id]
				),
				/api_token_scopes_check/,
				bad
			);
		}
	}
);

test(
	'pg: creating a token stores only the SHA-256 of its secret and never logs it',
	opts,
	async () => {
		logged.length = 0;
		const { token, plaintext } = await createApiToken(
			GROUP,
			{ name: 'hash check', level: 'read' },
			{ actorSubject: ADMIN.subject, actorEmail: ADMIN.email }
		);
		const m = /^cc_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$/.exec(plaintext);
		assert.ok(m, plaintext);
		assert.equal(m[1], token.id);
		const secret = m[2];
		assert.equal(Buffer.from(secret, 'base64url').length, 32);

		const { rows } = await pool!.query<{ secret_hash: Buffer; scopes: string[]; whole: string }>(
			`SELECT secret_hash, scopes, row_to_json(t)::text AS whole FROM api_token t WHERE id = $1`,
			[token.id]
		);
		assert.deepEqual(rows[0].secret_hash, createHash('sha256').update(secret).digest());
		assert.deepEqual(rows[0].secret_hash, hashSecret(secret));
		assert.deepEqual(rows[0].scopes, ['read']);
		assert.ok(!rows[0].whole.includes(secret), 'the secret is in the row');

		assert.ok(
			logged.some((l) => l.includes('api-token.created')),
			'creation logged nothing'
		);
		for (const line of logged) {
			assert.ok(!line.includes(secret), `the secret was logged: ${line}`);
		}
		const audit = await pool!.query<{ actor_subject: string; meta: object; all: string }>(
			`SELECT actor_subject, meta, row_to_json(a)::text AS all FROM audit_event a
		  WHERE action = 'api-token.created' AND target_id = $1`,
			[token.id]
		);
		assert.equal(audit.rows.length, 1);
		assert.equal(audit.rows[0].actor_subject, ADMIN.subject);
		assert.deepEqual(audit.rows[0].meta, { tokenName: 'hash check', scopes: ['read'] });
		assert.ok(!audit.rows[0].all.includes(secret), 'the secret is in the audit row');
	}
);

// ---------------------------------------------------------------------------
// Admin > API tokens
// ---------------------------------------------------------------------------

const pageEvent = (u: typeof ADMIN, body?: Record<string, string>) => {
	const form = new FormData();
	for (const [k, v] of Object.entries(body ?? {})) form.set(k, v);
	const href = `https://example.org/group/${GROUP.slug}/admin/api-tokens`;
	return {
		params: { slug: GROUP.slug },
		locals: { user: u },
		url: new URL(href),
		request: new Request(href, { method: 'POST', body: form })
	};
};

test('pg: an admin creates a token, sees its plaintext once, and revokes it', opts, async () => {
	logged.length = 0;
	const res = (await page.actions.create(
		pageEvent(ADMIN, { name: 'queue bot', level: 'read-write' })
	)) as { created: { id: string; name: string; plaintext: string } };
	const { id, plaintext } = res.created;
	assert.match(plaintext, new RegExp(`^cc_${id}_`));
	for (const line of logged) assert.ok(!line.includes(plaintext.slice(-43)), line);

	const listed = await page.load(pageEvent(ADMIN));
	const row = listed.tokens.find((t) => t.id === id);
	assert.ok(row, 'the new token is not listed');
	assert.deepEqual(
		Object.keys(row).sort(),
		['createdAt', 'createdBy', 'id', 'lastUsedAt', 'name', 'revokedAt', 'scopes'].sort()
	);
	assert.ok(!JSON.stringify(listed).includes(plaintext.slice(-43)), 'the load shows the secret');

	assert.equal(
		(
			await call(requestsRoute.GET, 'requests', {
				headers: { authorization: `Bearer ${plaintext}` }
			})
		).status,
		200
	);
	const out = await page.actions.revoke(pageEvent(ADMIN, { id }));
	assert.match((out as { message: string }).message, /Revoked queue bot/);
	const next = await call(requestsRoute.GET, 'requests', {
		headers: { authorization: `Bearer ${plaintext}` }
	});
	assert.equal(next.status, 401, 'the revoked token worked on the next request');
	assert.deepEqual(await next.json(), UNAUTHORIZED);

	const again = (await page.actions.revoke(pageEvent(ADMIN, { id }))) as { status: number };
	assert.equal(again.status, 409);
	const audit = await pool!.query<{
		action: string;
		actor_subject: string;
		meta: { tokenName: string };
	}>(
		`SELECT action, actor_subject, meta FROM audit_event
		  WHERE target_id = $1 ORDER BY id`,
		[id]
	);
	assert.deepEqual(
		audit.rows.map((r) => [r.action, r.actor_subject, r.meta.tokenName]),
		[
			['api-token.created', ADMIN.subject, 'queue bot'],
			['api-token.revoked', ADMIN.subject, 'queue bot']
		]
	);
});

test('pg: a moderator is refused the API tokens page and both of its actions', opts, async () => {
	const before = await pool!.query('SELECT count(*)::int AS n FROM api_token');
	await assert.rejects(page.load(pageEvent(MOD)), { status: 403 });
	await assert.rejects(
		page.actions.create(pageEvent(MOD, { name: 'sneaky', level: 'read-write' })),
		{ status: 403 }
	);
	const victim = (await page.load(pageEvent(ADMIN))).tokens.find((t) => !t.revokedAt)!;
	await assert.rejects(page.actions.revoke(pageEvent(MOD, { id: victim.id })), { status: 403 });
	const afterCount = await pool!.query('SELECT count(*)::int AS n FROM api_token');
	assert.equal(afterCount.rows[0].n, before.rows[0].n);
	const still = await pool!.query('SELECT revoked_at FROM api_token WHERE id = $1', [victim.id]);
	assert.equal(still.rows[0].revoked_at, null);
});

test('pg: the create action refuses a missing name and an unknown level', opts, async () => {
	for (const body of [
		{ name: '', level: 'read' },
		{ name: 'x', level: 'admin' },
		{ name: 'x'.repeat(101), level: 'read' }
	]) {
		const res = (await page.actions.create(pageEvent(ADMIN, body))) as { status: number };
		assert.equal(res.status, 400, JSON.stringify(body));
	}
});

// ---------------------------------------------------------------------------
// Every endpoint, every credential
// ---------------------------------------------------------------------------

type Endpoint = {
	name: string;
	write: boolean;
	run: (h: Record<string, string>) => Promise<Response>;
};
const endpoints = (ids: { member: string; request: () => Promise<string> }): Endpoint[] => [
	{
		name: 'GET members',
		write: false,
		run: (h) => call(membersRoute.GET, 'members', { headers: h })
	},
	{
		name: 'GET members/[id]',
		write: false,
		run: (h) =>
			call(memberRoute.GET, `members/${ids.member}`, { headers: h, params: { id: ids.member } })
	},
	{
		name: 'GET requests',
		write: false,
		run: (h) => call(requestsRoute.GET, 'requests', { headers: h })
	},
	{
		name: 'POST requests/[id]/approve',
		write: true,
		run: async (h) => {
			const id = await ids.request();
			return call(approveRoute.POST, `requests/${id}/approve`, {
				method: 'POST',
				headers: h,
				params: { id }
			});
		}
	},
	{
		name: 'POST requests/[id]/deny',
		write: true,
		run: async (h) => {
			const id = await ids.request();
			return call(denyRoute.POST, `requests/${id}/deny`, {
				method: 'POST',
				headers: h,
				params: { id }
			});
		}
	}
];

test(
	'pg: each endpoint answers each credential with the status its scope allows',
	opts,
	async () => {
		const member = await addMember('grace@example.org', 'Grace Hopper', 'Arlington');
		let n = 0;
		const request = () => pending(`applicant${n++}@example.org`);
		const creds: Cred[] = ['read', 'write', 'revoked', 'other-group', 'none', 'session-only'];
		for (const ep of endpoints({ member, request })) {
			for (const cred of creds) {
				const expected = cred === 'write' ? 200 : cred === 'read' ? (ep.write ? 403 : 200) : 401;
				const res = await ep.run(headers(cred));
				const body = await res.json();
				assert.equal(res.status, expected, `${ep.name} with ${cred}: ${JSON.stringify(body)}`);
				assert.equal(res.headers.get('content-type'), 'application/json');
				assert.match(res.headers.get('cache-control') ?? '', /no-store/);
				if (expected === 401) assert.deepEqual(body, UNAUTHORIZED, `${ep.name} with ${cred}`);
				if (expected === 403) assert.deepEqual(body, { error: 'insufficient_scope' });
			}
		}
		// A refused write left the request pending; only the write token decided any.
		const { rows } = await pool!.query<{ status: string; n: number }>(
			`SELECT status, count(*)::int AS n FROM access_request WHERE group_id = $1 GROUP BY status ORDER BY status`,
			[GROUP.id]
		);
		assert.deepEqual(
			rows.map((r) => [r.status, r.n]),
			[
				['approved', 1],
				['denied', 1],
				['pending', 10]
			]
		);
	}
);

test('pg: every malformed or refused token gets one identical 401 body', opts, async () => {
	const [, id, secret] = /^cc_(.+)_(.+)$/.exec(readToken)!;
	const flipped = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
	const bodies = new Set<string>();
	for (const auth of [
		'Bearer',
		'Bearer nonsense',
		`Basic ${readToken}`,
		`Bearer cc_${id}_${flipped}`,
		`Bearer cc_00000000-0000-4000-8000-000000000000_${secret}`,
		`Bearer cc_${id.toUpperCase()}_${secret}`,
		`Bearer ${revokedToken}`,
		`Bearer ${otherToken}`
	]) {
		const res = await call(membersRoute.GET, 'members', { headers: { authorization: auth } });
		assert.equal(res.status, 401, auth);
		assert.equal(res.headers.get('www-authenticate'), 'Bearer');
		bodies.add(await res.text());
	}
	assert.deepEqual([...bodies], [JSON.stringify(UNAUTHORIZED)]);
});

test('pg: a slug the token is not bound to is 401 whether or not it exists', opts, async () => {
	const missing = await call(membersRoute.GET, 'members', {
		slug: 'no-such-group',
		headers: headers('read')
	});
	const foreign = await call(membersRoute.GET, 'members', {
		slug: OTHER.slug,
		headers: headers('write')
	});
	assert.equal(missing.status, 401);
	assert.equal(foreign.status, 401);
	assert.deepEqual(await missing.json(), await foreign.json());
	for (const cred of ['none', 'revoked', 'session-only'] as Cred[]) {
		const res = await call(membersRoute.GET, 'members', {
			slug: 'no-such-group',
			headers: headers(cred)
		});
		assert.equal(res.status, 401, cred);
	}
});

test("pg: the token's own group answers 404 once it is no longer active", opts, async () => {
	await pool!.query(`UPDATE "group" SET status = 'archived' WHERE id = $1`, [OTHER.id]);
	try {
		const res = await call(membersRoute.GET, 'members', {
			slug: OTHER.slug,
			headers: headers('other-group')
		});
		assert.equal(res.status, 404);
		assert.deepEqual(await res.json(), { error: 'not_found' });
	} finally {
		await pool!.query(`UPDATE "group" SET status = 'active' WHERE id = $1`, [OTHER.id]);
	}
});

// ---------------------------------------------------------------------------
// The directory
// ---------------------------------------------------------------------------

test('pg: the member list returns directory fields only, paged by cursor', opts, async () => {
	const ids = [];
	for (let i = 0; i < 5; i++) ids.push(await addMember(`m${i}@example.org`, `Member ${i}`, 'Oslo'));
	const all: { id: string }[] = [];
	let cursor: string | null = null;
	let pages = 0;
	do {
		const q = `members?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
		const u = new URL(`https://example.org/api/v1/groups/${GROUP.slug}/${q}`);
		const res = await membersRoute.GET({
			request: new Request(u, { headers: headers('read') }),
			params: { slug: GROUP.slug },
			url: u,
			locals: {}
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			members: Record<string, unknown>[];
			nextCursor: string | null;
		};
		assert.ok(body.members.length <= 2);
		for (const m of body.members) {
			assert.deepEqual(Object.keys(m).sort(), ['avatarId', 'city', 'id', 'name', 'ref']);
		}
		all.push(...(body.members as { id: string }[]));
		cursor = body.nextCursor;
		pages++;
	} while (cursor && pages < 10);
	assert.equal(pages, 3);
	assert.deepEqual(
		all.map((m) => m.id),
		ids,
		'pages skipped, repeated or reordered members'
	);
	const whole = await call(membersRoute.GET, 'members', { headers: headers('read') });
	const text = await whole.text();
	for (const leak of ['m0@example.org', 'public bit', '555 0100']) {
		assert.ok(!text.includes(leak), `the list carries ${leak}`);
	}
});

test('pg: the member list defaults to 50, caps at 200 and refuses a bad cursor', opts, async () => {
	await pool!.query(
		`INSERT INTO member (group_id, email, name, status)
		 SELECT $1, 'bulk' || g || '@example.org', 'Bulk ' || lpad(g::text, 3, '0'), 'active'
		   FROM generate_series(1, 205) g`,
		[GROUP.id]
	);
	const get = async (q: string) => {
		const u = new URL(`https://example.org/api/v1/groups/${GROUP.slug}/members${q}`);
		return membersRoute.GET({
			request: new Request(u, { headers: headers('read') }),
			params: { slug: GROUP.slug },
			url: u,
			locals: {}
		});
	};
	assert.equal(((await (await get('')).json()) as { members: unknown[] }).members.length, 50);
	assert.equal(
		((await (await get('?limit=200')).json()) as { members: unknown[] }).members.length,
		200
	);
	for (const q of ['?limit=201', '?limit=0', '?limit=abc', '?limit=1.5']) {
		assert.equal((await get(q)).status, 400, q);
	}
	assert.equal((await get('?cursor=not-a-uuid')).status, 400);
	assert.equal((await get('?cursor=00000000-0000-4000-8000-000000000000')).status, 400);
});

test('pg: one member comes back in the list form, or 404', opts, async () => {
	const id = await addMember('ada@example.org', 'Ada Lovelace', 'London');
	const res = await call(memberRoute.GET, `members/${id}`, {
		headers: headers('read'),
		params: { id }
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {
		member: { id, ref: id, name: 'Ada Lovelace', city: 'London', avatarId: null }
	});
	const other = await call(memberRoute.GET, 'members/x', {
		headers: headers('read'),
		params: { id: '00000000-0000-4000-8000-000000000000' }
	});
	assert.equal(other.status, 404);
	assert.deepEqual(await other.json(), { error: 'not_found' });
});

// ---------------------------------------------------------------------------
// The request queue
// ---------------------------------------------------------------------------

test(
	'pg: the request list carries priorDenials and details as the admin page does',
	opts,
	async () => {
		const first = await pending('lin@example.org');
		await call(denyRoute.POST, `requests/${first}/deny`, {
			method: 'POST',
			headers: headers('write'),
			params: { id: first },
			body: JSON.stringify({ reason: 'not an alum' })
		});
		await pending('lin@example.org');
		const res = await call(requestsRoute.GET, 'requests', { headers: headers('read') });
		const body = (await res.json()) as {
			requests: { email: string; priorDenials: { reason: string }[]; details: unknown[] }[];
		};
		assert.equal(body.requests.length, 1);
		assert.equal(body.requests[0].email, 'lin@example.org');
		assert.deepEqual(
			body.requests[0].priorDenials.map((d) => d.reason),
			['not an alum']
		);
		assert.ok(Array.isArray(body.requests[0].details));
	}
);

test(
	'pg: an API approval sends the approval email and a denial sends none, as the form actions do',
	opts,
	async () => {
		const viaApi = await pending('api-yes@example.org');
		const approved = await call(approveRoute.POST, `requests/${viaApi}/approve`, {
			method: 'POST',
			headers: headers('write'),
			params: { id: viaApi }
		});
		assert.equal(approved.status, 200);
		const body = (await approved.json()) as { status: string; memberId: string };
		assert.equal(body.status, 'approved');
		assert.ok(body.memberId);
		assert.deepEqual(mail, ['api-yes@example.org']);
		assert.deepEqual(revoked, []);

		const denyId = await pending('api-no@example.org');
		const denied = await call(denyRoute.POST, `requests/${denyId}/deny`, {
			method: 'POST',
			headers: headers('write'),
			params: { id: denyId }
		});
		assert.equal(denied.status, 200);
		assert.deepEqual(mail, ['api-yes@example.org'], 'the denial sent mail');
		assert.deepEqual(revoked, ['email:api-no@example.org']);

		// The same pair through Admin > Requests, as an admin and as a moderator.
		for (const who of [ADMIN, MOD]) {
			mail.length = 0;
			revoked.length = 0;
			const yes = await pending(`form-yes-${who.name}@example.org`);
			const no = await pending(`form-no-${who.name}@example.org`);
			const ev = (id: string) => {
				const form = new FormData();
				form.set('id', id);
				const href = `https://example.org/group/${GROUP.slug}/admin/requests`;
				return {
					params: { slug: GROUP.slug },
					locals: { user: who },
					url: new URL(href),
					request: new Request(href, { method: 'POST', body: form })
				};
			};
			assert.match(
				((await requestsPage.actions.approve(ev(yes))) as { message: string }).message,
				/Approved/
			);
			assert.match(
				((await requestsPage.actions.deny(ev(no))) as { message: string }).message,
				/Denied/
			);
			assert.deepEqual(mail, [`form-yes-${who.name}@example.org`], who.name);
			assert.deepEqual(revoked, [`email:form-no-${who.name}@example.org`], who.name);
		}
	}
);

test('pg: a decided request is 409 and an unknown one 404, on both writes', opts, async () => {
	const id = await pending('twice@example.org');
	const post = (r: Handler, action: string, rid: string) =>
		call(r, `requests/${rid}/${action}`, {
			method: 'POST',
			headers: headers('write'),
			params: { id: rid }
		});
	assert.equal((await post(approveRoute.POST, 'approve', id)).status, 200);
	mail.length = 0;
	for (const [r, a] of [
		[approveRoute.POST, 'approve'],
		[denyRoute.POST, 'deny']
	] as const) {
		const res = await post(r, a, id);
		assert.equal(res.status, 409, a);
		assert.deepEqual(await res.json(), { error: 'not_pending' });
		assert.equal((await post(r, a, '00000000-0000-4000-8000-000000000000')).status, 404, a);
		assert.equal((await post(r, a, 'not-a-uuid')).status, 404, a);
	}
	assert.deepEqual(mail, [], 'a refused approval mailed the applicant');
});

test('pg: a deny reason is optional JSON of at most 500 characters', opts, async () => {
	const deny = async (body: string | undefined) => {
		const id = await pending(`reason${Math.random().toString(36).slice(2)}@example.org`);
		const res = await call(denyRoute.POST, `requests/${id}/deny`, {
			method: 'POST',
			headers: { ...headers('write'), 'content-type': 'application/json' },
			params: { id },
			body
		});
		const row = await pool!.query<{ status: string; deny_reason: string | null }>(
			'SELECT status, deny_reason FROM access_request WHERE id = $1',
			[id]
		);
		return { status: res.status, row: row.rows[0] };
	};
	assert.deepEqual(await deny(undefined), {
		status: 200,
		row: { status: 'denied', deny_reason: null }
	});
	assert.deepEqual(await deny('{}'), { status: 200, row: { status: 'denied', deny_reason: null } });
	const ok = 'r'.repeat(500);
	assert.deepEqual(await deny(JSON.stringify({ reason: ok })), {
		status: 200,
		row: { status: 'denied', deny_reason: ok }
	});
	for (const bad of [
		JSON.stringify({ reason: 'r'.repeat(501) }),
		'{"reason": 5}',
		'not json',
		'[]'
	]) {
		const got = await deny(bad);
		assert.equal(got.status, 400, bad);
		assert.equal(got.row.status, 'pending', `${bad} still decided the request`);
	}
});

test('pg: token-authenticated writes audit as token:{id} with the token name', opts, async () => {
	const yes = await pending('audit-yes@example.org');
	const no = await pending('audit-no@example.org');
	await call(approveRoute.POST, `requests/${yes}/approve`, {
		method: 'POST',
		headers: headers('write'),
		params: { id: yes }
	});
	await call(denyRoute.POST, `requests/${no}/deny`, {
		method: 'POST',
		headers: headers('write'),
		params: { id: no },
		body: JSON.stringify({ reason: 'duplicate' })
	});
	const { rows } = await pool!.query<{
		action: string;
		actor_subject: string;
		actor_email: string | null;
		meta: Record<string, unknown>;
	}>(
		`SELECT action, actor_subject, actor_email, meta FROM audit_event
		  WHERE group_id = $1 AND target_email IN ('audit-yes@example.org', 'audit-no@example.org')
		    AND action <> 'request.submitted'
		  ORDER BY action`,
		[GROUP.id]
	);
	assert.deepEqual(
		rows.map((r) => r.action),
		['member.created', 'request.approved', 'request.denied']
	);
	for (const r of rows) {
		assert.equal(r.actor_subject, `token:${writeTokenId}`, r.action);
		assert.equal(r.actor_email, null, r.action);
		assert.equal(r.meta.tokenName, 'writer', r.action);
	}
	assert.equal(rows.find((r) => r.action === 'request.denied')!.meta.reason, 'duplicate');
	const decided = await pool!.query<{ decided_by: string }>(
		'SELECT decided_by FROM access_request WHERE id = ANY($1::uuid[]) ORDER BY decided_by',
		[[yes, no]]
	);
	assert.deepEqual(
		decided.rows.map((r) => r.decided_by),
		[`token:${writeTokenId}`, `token:${writeTokenId}`]
	);
});

// ---------------------------------------------------------------------------
// Rate limit and last use
// ---------------------------------------------------------------------------

test(
	'pg: a token over its rate limit gets 429 with Retry-After, keyed by token',
	opts,
	async () => {
		limiter.limited = true;
		const res = await call(membersRoute.GET, 'members', { headers: headers('read') });
		assert.equal(res.status, 429);
		assert.deepEqual(await res.json(), { error: 'rate_limited' });
		assert.equal(res.headers.get('retry-after'), '60');
		const readId = /^cc_(.+?)_/.exec(readToken)![1];
		assert.deepEqual(limiter.keys, [`test:api-token:${readId}`]);

		// A request that never authenticated spends no token's bucket.
		limiter.keys.length = 0;
		await call(membersRoute.GET, 'members', { headers: headers('none') });
		await call(membersRoute.GET, 'members', { headers: headers('revoked') });
		assert.deepEqual(limiter.keys, []);
	}
);

test('pg: last_used_at moves at most once a minute per token', opts, async () => {
	const readId = /^cc_(.+?)_/.exec(readToken)![1];
	const stamp = async () =>
		(
			await pool!.query<{ t: Date | null }>(
				'SELECT last_used_at AS t FROM api_token WHERE id = $1',
				[readId]
			)
		).rows[0].t;
	await pool!.query(
		`UPDATE api_token SET last_used_at = now() - interval '2 minutes' WHERE id = $1`,
		[readId]
	);
	const old = await stamp();
	await call(requestsRoute.GET, 'requests', { headers: headers('read') });
	const first = await stamp();
	assert.ok(first! > old!, 'a use after a minute did not move it');
	await call(requestsRoute.GET, 'requests', { headers: headers('read') });
	assert.deepEqual(await stamp(), first, 'a second use inside the minute moved it again');
});

// ---------------------------------------------------------------------------
// Reference docs
// ---------------------------------------------------------------------------

test('the API is documented: tokens, scopes, every endpoint, the exclusions and the table', async () => {
	const { readFileSync } = await import('node:fs');
	const features = readFileSync(new URL('../../../docs/features.md', import.meta.url), 'utf8');
	const api = features.slice(
		features.indexOf('\n## API\n'),
		features.indexOf('\n## Roster export\n')
	);
	assert.ok(api.length > 1000, 'docs/features.md has no API section before Roster export');
	for (const s of [
		'/admin/api-tokens',
		'`read`',
		'`write`',
		'#### `GET /members`',
		'#### `GET /members/<id>`',
		'#### `GET /requests`',
		'#### `POST /requests/<id>/approve`',
		'#### `POST /requests/<id>/deny`',
		'insufficient_scope',
		'Retry-After',
		'`409`',
		'### Left out on purpose',
		'`api-token.created`',
		'`api-token.revoked`',
		'token:<token id>'
	]) {
		assert.ok(api.includes(s), `the API section does not mention ${s}`);
	}
	const model = readFileSync(new URL('../../../docs/data-model.md', import.meta.url), 'utf8');
	for (const col of ['secret_hash', 'scopes', 'created_by', 'last_used_at', 'revoked_at']) {
		assert.match(model, new RegExp(`\\*\\*\`api_token\`\\*\\*[^\\n]*\`${col}\``), col);
	}
});
