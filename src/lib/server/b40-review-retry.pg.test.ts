import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import { NEARBY_DEFAULTS } from '$lib/nearby';

const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 6 }) : null;
let beforeCleanupLock: null | (() => Promise<void>) = null;
const revoked: string[] = [];
const deletedSessions: string[] = [];
const deletedCookies: string[] = [];

mock.module('$lib/server/postgres', { namedExports: {
  pgPool: () => pool,
  query: (sql: string, values?: unknown[]) => pool!.query(sql, values),
  withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({ query: async (sql: string, values?: unknown[]) => {
        if (beforeCleanupLock && sql.includes("'member-removal:'")) {
          const hook = beforeCleanupLock;
          beforeCleanupLock = null;
          await hook();
        }
        return client.query(sql, values);
      } } as pg.PoolClient);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
  }
} });
const tag = randomBytes(4).toString('hex');
const A = { id: '', slug: `b40-retry-a-${tag}`, name: 'A', landingMd: null, status: 'active', showcaseEnabled: true, showcaseMax: null, showcaseRandom: false, ...NEARBY_DEFAULTS };
const B = { id: '', slug: `b40-retry-b-${tag}`, name: 'B', landingMd: null, status: 'active', showcaseEnabled: true, showcaseMax: null, showcaseRandom: false, ...NEARBY_DEFAULTS };
const email = `b40-retry-${tag}@example.org`;
const owner = { id: email, email, subject: `email:${email}`, name: 'Owner', image: '' };
const sid = 'session-used-by-both-groups';
mock.module('$lib/server/groups', { namedExports: {
  getGroupBySlug: async (slug: string) => [A, B].find((g) => g.slug === slug) ?? null,
  resolveGroupAdmin: async () => false
} });
mock.module('$lib/server/log', { namedExports: {
  log: { debug() {}, info() {}, warn() {}, error() {} }
} });
mock.module('$lib/server/session-store', { namedExports: {
  deleteSession: async (s: string) => { deletedSessions.push(s); },
  deleteUserSessions: async (s: string) => { revoked.push(s); return 1; },
  SESSION_COOKIE_NAME: 'session', SESSION_COOKIE_OPTIONS: { path: '/' }
} });
const { migrate } = await import('./migrations');
const { putAvatar, getAvatarByEmail, emailMd5 } = await import('./avatars');
const { hardPurgeMember } = await import('./member-write');
const { removeMember } = await import('./member-removal');
const edit = await import('../../routes/group/[slug]/members/[id]/edit/+page.server');
const removal = await import('../../routes/group/[slug]/removal/[id]/+page.server');
let memberId = '';
const bytes = Buffer.from('photo belonging to a member of A and B');
before(async () => {
  if (!pool) return;
  await migrate(pool);
  for (const g of [A, B]) {
    g.id = (await pool.query('INSERT INTO "group" (slug, name) VALUES ($1, $2) RETURNING id', [g.slug, g.name])).rows[0].id;
  }
});
beforeEach(async () => {
  beforeCleanupLock = null;
  revoked.length = deletedSessions.length = deletedCookies.length = 0;
  if (!pool) return;
  await pool.query('DELETE FROM member WHERE group_id = ANY($1::uuid[])', [[A.id, B.id]]);
  for (const g of [A, B]) {
    const { rows } = await pool.query('INSERT INTO member (group_id, email, name) VALUES ($1, $2, $3) RETURNING id', [g.id, email, 'Owner']);
    if (g === A) memberId = rows[0].id;
  }
  await putAvatar(email, bytes, 'image/png');
});
after(async () => {
  if (!pool) return;
  await pool.query('DELETE FROM audit_event WHERE group_id = ANY($1::uuid[])', [[A.id, B.id]]);
  await pool.query('DELETE FROM "group" WHERE id = ANY($1::uuid[])', [[A.id, B.id]]);
  await pool.query('DELETE FROM member_avatar WHERE email_md5 = $1', [emailMd5(email)]);
  await pool.end();
});

for (const route of ['edit', 'removal'] as const) {
  test(`review R2: an overlapping ${route} retry keeps the shared session cookie`, opts, async () => {
    await hardPurgeMember(A, memberId, { actorSubject: owner.subject, actorEmail: email });
    let overtaken = false;
    // Both attempts have read the real pending deletion before either cleanup
    // completes. Let the second finish before the first takes its cleanup lock.
    beforeCleanupLock = async () => {
      assert.deepEqual(await removeMember(A, memberId, owner, sid), { ok: true, self: true });
      overtaken = true;
    };
    const url = new URL(`https://example.org/group/${A.slug}/${route === 'edit' ? `members/${memberId}/edit` : `removal/${memberId}`}`);
    const event = {
      params: { slug: A.slug, id: memberId }, locals: { user: owner }, url,
      cookies: { get: () => sid, delete: (name: string) => { deletedCookies.push(name); } }
    } as never;
    let status: number | undefined;
    try {
      const result = await (route === 'edit' ? edit.actions.delete(event) : removal.actions.default(event));
      status = (result as { status?: number })?.status;
    } catch (e) { status = (e as { status?: number }).status; }
    assert.ok(overtaken, 'the test did not reach the cleanup lock');
    assert.equal(status, 303);
    assert.deepEqual(Buffer.from((await getAvatarByEmail(email))!.bytes!), bytes);
    assert.deepEqual(revoked, []);
    assert.deepEqual(deletedSessions, []);
    const completed = await pool!.query("SELECT 1 FROM audit_event WHERE target_id = $1 AND action = 'member.removal-completed'", [memberId]);
    assert.equal(completed.rowCount, 1);
    console.log(JSON.stringify({ route, status, deletedCookies, revoked, deletedSessions, completions: completed.rowCount }));
    assert.deepEqual(deletedCookies, [], 'the retry signed the member out of B');
  });
}
