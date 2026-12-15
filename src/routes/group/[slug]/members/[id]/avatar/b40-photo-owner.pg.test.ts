import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { NEARBY_DEFAULTS } from '$lib/nearby';

// A photo is keyed by address, so one person has one photo in every group they
// belong to. These drive the avatar route and the member removal against a real
// Postgres, on the default skin (no avatar-role field, so the audit row is the
// only trail a photo change leaves), with two groups sharing one address.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 6 }) : null;

let failAudit = false;
const revoked: string[] = [];

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			const real = client.query.bind(client) as (t: string, v?: unknown[]) => Promise<unknown>;
			const injecting = (text: string, values?: unknown[]) => {
				if (failAudit && /INSERT INTO audit_event/.test(text)) {
					throw new Error('injected audit failure');
				}
				return real(text, values);
			};
			try {
				await client.query('BEGIN');
				const out = await fn({ query: injecting } as unknown as pg.PoolClient);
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

const tag = randomBytes(4).toString('hex');
const A = { id: '', slug: `b40-a-${tag}`, name: 'B40 A', landingMd: null, status: 'active', showcaseEnabled: true, showcaseMax: null, showcaseRandom: false, ...NEARBY_DEFAULTS };
const B = { id: '', slug: `b40-b-${tag}`, name: 'B40 B', landingMd: null, status: 'active', showcaseEnabled: true, showcaseMax: null, showcaseRandom: false, ...NEARBY_DEFAULTS };

const user = (email: string) => ({ id: email, email, subject: `email:${email}`, name: email, image: '' });
const VICTIM = user(`victim-${tag}@example.org`);
const LONER = user(`loner-${tag}@example.org`);
const ADMIN_A = user(`admin-a-${tag}@example.org`);
const SUPER = user(`super-${tag}@example.org`);

mock.module('$lib/server/groups', {
	namedExports: {
		getGroupBySlug: async (slug: string) => [A, B].find((g) => g.slug === slug) ?? null,
		resolveGroupAdmin: async (g: { id: string }, u: { subject?: string } | null) =>
			u?.subject === SUPER.subject || (u?.subject === ADMIN_A.subject && g.id === A.id)
	}
});
mock.module('$lib/server/admin', {
	namedExports: { isAdmin: (s: string | null | undefined) => s === SUPER.subject }
});
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});
mock.module('$lib/server/session-store', {
	namedExports: {
		deleteSession: async () => {},
		deleteUserSessions: async (subject: string) => {
			revoked.push(subject);
			return 1;
		},
		SESSION_COOKIE_NAME: 'session',
		SESSION_COOKIE_OPTIONS: { path: '/' }
	}
});

const { migrate } = await import('../../../../../../lib/server/migrations');
const { getAvatarByEmail, emailMd5 } = await import('../../../../../../lib/server/avatars');
const { removeMember } = await import('../../../../../../lib/server/member-removal');
const avatar = await import('./+server');

const ids: Record<string, string> = {};

async function addMember(group: typeof A, email: string): Promise<string> {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name) VALUES ($1, $2, 'Member') RETURNING id`,
		[group.id, email]
	);
	return rows[0].id;
}

const png = (shade: number) =>
	sharp({ create: { width: 8, height: 8, channels: 3, background: { r: shade, g: 9, b: 9 } } })
		.png()
		.toBuffer();

async function call(
	method: 'POST' | 'DELETE',
	group: typeof A,
	memberId: string,
	actor: typeof VICTIM,
	shade = 120
): Promise<number> {
	const at = new URL(`https://dir.example.org/group/${group.slug}/members/${memberId}/avatar`);
	const init: RequestInit = { method };
	if (method === 'POST') {
		const body = new FormData();
		body.append('photo', new File([new Uint8Array(await png(shade))], 'p', { type: 'image/png' }));
		init.body = body;
	}
	const event = {
		params: { slug: group.slug, id: memberId },
		locals: { user: actor },
		request: new Request(at, init),
		url: at
	} as never;
	try {
		const res = await (method === 'POST' ? avatar.POST(event) : avatar.DELETE(event));
		return res.status;
	} catch (e) {
		const status = (e as { status?: number }).status;
		if (typeof status === 'number') return status;
		throw e;
	}
}

async function avatarAudits(memberId: string) {
	const { rows } = await pool!.query<{
		action: string;
		actor_subject: string | null;
		target_id: string;
		target_email: string;
		group_id: string;
	}>(
		`SELECT action, actor_subject, target_id, target_email::text, group_id
		   FROM audit_event WHERE target_id = $1 ORDER BY at`,
		[memberId]
	);
	return rows;
}

const photoBytes = async (email: string) => {
	const row = await getAvatarByEmail(email);
	return row?.source === 'upload' && row.bytes ? Buffer.from(row.bytes).toString('hex') : null;
};

before(async () => {
	if (!pool) return;
	await migrate(pool);
	for (const g of [A, B]) {
		const { rows } = await pool.query<{ id: string }>(
			`INSERT INTO "group" (slug, name) VALUES ($1, $2) RETURNING id`,
			[g.slug, g.name]
		);
		g.id = rows[0].id;
	}
});

beforeEach(async () => {
	failAudit = false;
	revoked.length = 0;
	if (!pool) return;
	await pool.query('DELETE FROM member WHERE group_id = ANY($1::uuid[])', [[A.id, B.id]]);
	await pool.query('DELETE FROM member_avatar WHERE email_md5 = ANY($1::text[])', [
		[VICTIM.email, LONER.email].map(emailMd5)
	]);
	ids.victimA = await addMember(A, VICTIM.email);
	ids.victimB = await addMember(B, VICTIM.email);
	ids.lonerA = await addMember(A, LONER.email);
});

after(async () => {
	if (!pool) return;
	await pool.query('DELETE FROM audit_event WHERE group_id = ANY($1::uuid[])', [[A.id, B.id]]);
	await pool.query('DELETE FROM "group" WHERE id = ANY($1::uuid[])', [[A.id, B.id]]);
	await pool.query('DELETE FROM member_avatar WHERE email_md5 = ANY($1::text[])', [
		[VICTIM.email, LONER.email].map(emailMd5)
	]);
	await pool.end();
});

test('B40.1: an admin of A is refused a photo write for a member who is also in B', opts, async () => {
	assert.equal(await call('POST', B, ids.victimB, VICTIM, 40), 200, 'the owner could not set up');
	const owned = await photoBytes(VICTIM.email);

	assert.equal(await call('POST', A, ids.victimA, ADMIN_A, 200), 403, 'replacement not refused');
	assert.equal(await call('DELETE', A, ids.victimA, ADMIN_A), 403, 'removal not refused');
	assert.equal(await photoBytes(VICTIM.email), owned, "A's admin changed the photo B shows");
	assert.deepEqual(await avatarAudits(ids.victimA), [], 'a refused write left an audit row');
});

test('B40.1: an admin of A still changes the photo of a member in A alone', opts, async () => {
	assert.equal(await call('POST', A, ids.lonerA, ADMIN_A), 200);
	assert.ok(await photoBytes(LONER.email));
	assert.equal(await call('DELETE', A, ids.lonerA, ADMIN_A), 200);
	assert.equal(await photoBytes(LONER.email), null);
});

test('B40.1: the owner and a superadmin may replace and remove a photo two groups show', opts, async () => {
	for (const actor of [VICTIM, SUPER]) {
		assert.equal(await call('POST', A, ids.victimA, actor, 60), 200, actor.email);
		assert.ok(await photoBytes(VICTIM.email), actor.email);
		assert.equal(await call('DELETE', A, ids.victimA, actor), 200, actor.email);
		assert.equal(await photoBytes(VICTIM.email), null, actor.email);
	}
});

test('B40.2: removing a two-group member from A leaves the photo and the sessions', opts, async () => {
	assert.equal(await call('POST', A, ids.victimA, VICTIM), 200);
	const owned = await photoBytes(VICTIM.email);
	revoked.length = 0;

	const out = await removeMember(A, ids.victimA, ADMIN_A, undefined);
	assert.deepEqual(out, { ok: true, self: false });
	const { rowCount } = await pool!.query('SELECT 1 FROM member WHERE id = $1', [ids.victimA]);
	assert.equal(rowCount, 0, 'the removal did not complete');
	assert.equal(await photoBytes(VICTIM.email), owned, 'the photo B shows was deleted');
	assert.deepEqual(revoked, [], 'sessions B still relies on were revoked');
	const { rows } = await pool!.query(
		`SELECT 1 FROM audit_event WHERE target_id = $1 AND action = 'member.removal-completed'`,
		[ids.victimA]
	);
	assert.equal(rows.length, 1, 'the removal was left pending');
});

test('B40.2: removing a one-group member removes the photo and revokes the sessions', opts, async () => {
	assert.equal(await call('POST', A, ids.lonerA, LONER), 200);
	revoked.length = 0;

	const out = await removeMember(A, ids.lonerA, ADMIN_A, undefined);
	assert.deepEqual(out, { ok: true, self: false });
	assert.equal(await getAvatarByEmail(LONER.email), null, 'the photo outlived its only member');
	assert.deepEqual(revoked, [LONER.subject]);
});

test('B40.3: each put and delete leaves exactly one audit row naming actor, member and group', opts, async () => {
	assert.equal(await call('POST', A, ids.lonerA, ADMIN_A), 200);
	assert.equal(await call('DELETE', A, ids.lonerA, LONER), 200);
	const rows = await avatarAudits(ids.lonerA);
	assert.deepEqual(
		rows.map((r) => [r.action, r.actor_subject, r.target_id, r.target_email, r.group_id]),
		[
			['member.avatar-replaced', ADMIN_A.subject, ids.lonerA, LONER.email, A.id],
			['member.avatar-removed', LONER.subject, ids.lonerA, LONER.email, A.id]
		]
	);
});

test('B40.3: an audit insert that fails leaves the photo as it was', opts, async () => {
	assert.equal(await call('POST', A, ids.lonerA, LONER, 30), 200);
	const owned = await photoBytes(LONER.email);
	const audited = (await avatarAudits(ids.lonerA)).length;

	failAudit = true;
	await assert.rejects(call('POST', A, ids.lonerA, LONER, 220), /injected audit failure/);
	assert.equal(await photoBytes(LONER.email), owned, 'the replacement committed without its audit row');
	await assert.rejects(call('DELETE', A, ids.lonerA, LONER), /injected audit failure/);
	assert.equal(await photoBytes(LONER.email), owned, 'the removal committed without its audit row');
	assert.equal((await avatarAudits(ids.lonerA)).length, audited);
});
