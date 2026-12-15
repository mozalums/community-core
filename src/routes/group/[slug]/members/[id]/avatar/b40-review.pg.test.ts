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
let afterCheck: null | { kind: 'route' | 'cleanup'; run: () => Promise<void> } = null;
const deletedSessions: string[] = [];
let joinedBeforeMutation = false;
let joining: Promise<unknown> | null = null;
async function joinDuringCheck() {
  joining = addMember(B, LONER.email);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    joinedBeforeMutation = await Promise.race([
      joining.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 250); })
    ]);
  } finally { clearTimeout(timer); }
}
async function injectAfterCheck(text: string, result: unknown) {
  const kind = /SELECT 1 FROM member WHERE email =/.test(text) ? 'route'
    : /SELECT 1 FROM member\s+WHERE group_id <>/.test(text) ? 'cleanup' : null;
  if (afterCheck && afterCheck.kind === kind) {
    const hook = afterCheck.run;
    afterCheck = null;
    await hook();
  }
  return result;
}
const revoked: string[] = [];

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: async (text: string, values?: unknown[]) => injectAfterCheck(text, await pool!.query(text, values)),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			const real = client.query.bind(client) as (t: string, v?: unknown[]) => Promise<unknown>;
			const injecting = async (text: string, values?: unknown[]) => {
				if (failAudit && /INSERT INTO audit_event/.test(text)) {
					throw new Error('injected audit failure');
				}
				return injectAfterCheck(text, await real(text, values));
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
		deleteSession: async (sid: string) => { deletedSessions.push(sid); },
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
	afterCheck = null;
	joining = null;
	joinedBeforeMutation = false;
	deletedSessions.length = 0;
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


for (const method of ['POST', 'DELETE'] as const) {
  test(`review R1: ${method} refuses a second membership committed after the precheck`, opts, async () => {
    assert.equal(await call('POST', A, ids.lonerA, LONER, 30), 200);
    const owned = await photoBytes(LONER.email);
    afterCheck = { kind: 'route', run: joinDuringCheck };
    const status = await call(method, A, ids.lonerA, ADMIN_A, 220);
    assert.ok(joining, 'the test did not reach the membership check');
    await joining;
    const { rowCount } = await pool!.query('SELECT 1 FROM member WHERE group_id = $1 AND email = $2', [B.id, LONER.email]);
    console.log(JSON.stringify({ method, status, otherMemberships: rowCount, photoUnchanged: await photoBytes(LONER.email) === owned }));
    assert.equal(status, joinedBeforeMutation ? 403 : 200);
    if (joinedBeforeMutation) assert.equal(await photoBytes(LONER.email), owned);
  });
}

test('review R2: a two-group self-removal preserves the current session too', opts, async () => {
  assert.equal(await call('POST', A, ids.victimA, VICTIM), 200);
  const owned = await photoBytes(VICTIM.email);
  const out = await removeMember(A, ids.victimA, VICTIM, 'current-session-shared-with-B');
  assert.deepEqual(out, { ok: true, self: true });
  assert.equal(await photoBytes(VICTIM.email), owned);
  assert.deepEqual(revoked, []);
  assert.deepEqual(deletedSessions, [], 'the session used by group B was revoked');
});

test('review R2: cleanup preserves photo and sessions when B joins after its check', opts, async () => {
  assert.equal(await call('POST', A, ids.lonerA, LONER), 200);
  const owned = await photoBytes(LONER.email);
  afterCheck = { kind: 'cleanup', run: joinDuringCheck };
  const out = await removeMember(A, ids.lonerA, ADMIN_A, undefined);
  assert.ok(joining, 'the test did not reach the membership check');
  await joining;
  const { rowCount } = await pool!.query('SELECT 1 FROM member WHERE group_id = $1 AND email = $2', [B.id, LONER.email]);
  console.log(JSON.stringify({ out, otherMemberships: rowCount, photoUnchanged: await photoBytes(LONER.email) === owned, revoked }));
  assert.deepEqual(out, { ok: true, self: false });
  if (joinedBeforeMutation) {
    assert.equal(await photoBytes(LONER.email), owned, 'the photo B shows was deleted');
    assert.deepEqual(revoked, []);
  }
});

