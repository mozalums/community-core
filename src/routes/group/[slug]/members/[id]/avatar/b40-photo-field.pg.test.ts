import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { EVERY_ROLE_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// The avatar route on a skin with an avatar-role field, against a real
// Postgres: the photo, its URL on the member row and the audit row commit or
// roll back together. b40-photo-owner.pg.test.ts covers the skin without one.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;

let failAudit = false;

mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(EVERY_ROLE_FIELDS) });
mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			const real = client.query.bind(client) as (t: string, v?: unknown[]) => Promise<unknown>;
			const injecting = (text: string, values?: unknown[]) => {
				if (failAudit && /INSERT INTO audit_event/.test(text) && /avatar-/.test(String(values?.[1]))) {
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
const GROUP = { id: '', slug: `b40-field-${tag}`, name: 'B40 field', landingMd: null, status: 'active' };
const EMAIL = `field-${tag}@example.org`;
const OWNER = { id: EMAIL, email: EMAIL, subject: `email:${EMAIL}`, name: 'Owner', image: '' };

mock.module('$lib/server/groups', {
	namedExports: { getGroupBySlug: async () => GROUP, resolveGroupAdmin: async () => false }
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});

const { migrate } = await import('../../../../../../lib/server/migrations');
const { getAvatarByEmail, emailMd5 } = await import('../../../../../../lib/server/avatars');
const avatar = await import('./+server');

let memberId = '';

async function call(method: 'POST' | 'DELETE', shade = 90): Promise<number> {
	const at = new URL(`https://dir.example.org/group/${GROUP.slug}/members/${memberId}/avatar`);
	const init: RequestInit = { method };
	if (method === 'POST') {
		const png = await sharp({
			create: { width: 8, height: 8, channels: 3, background: { r: shade, g: 9, b: 9 } }
		})
			.png()
			.toBuffer();
		const body = new FormData();
		body.append('photo', new File([new Uint8Array(png)], 'p', { type: 'image/png' }));
		init.body = body;
	}
	const event = {
		params: { slug: GROUP.slug, id: memberId },
		locals: { user: OWNER },
		request: new Request(at, init),
		url: at
	} as never;
	const res = await (method === 'POST' ? avatar.POST(event) : avatar.DELETE(event));
	return res.status;
}

async function state() {
	const photo = await getAvatarByEmail(EMAIL);
	const { rows } = await pool!.query<{ photo: string | null }>(
		`SELECT private_data->>'photo' AS photo FROM member WHERE id = $1`,
		[memberId]
	);
	const audits = await pool!.query<{ action: string; actor_subject: string; group_id: string }>(
		`SELECT action, actor_subject, group_id FROM audit_event
		  WHERE target_id = $1 AND action LIKE 'member.avatar-%' ORDER BY at`,
		[memberId]
	);
	return {
		bytes: photo?.source === 'upload' && photo.bytes ? Buffer.from(photo.bytes).toString('hex') : null,
		field: rows[0]?.photo ?? null,
		audits: audits.rows.map((r) => [r.action, r.actor_subject, r.group_id])
	};
}

before(async () => {
	if (!pool) return;
	await migrate(pool);
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $2) RETURNING id`,
		[GROUP.slug, GROUP.name]
	);
	GROUP.id = rows[0].id;
});

beforeEach(async () => {
	failAudit = false;
	if (!pool) return;
	await pool.query('DELETE FROM member WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM member_avatar WHERE email_md5 = $1', [emailMd5(EMAIL)]);
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name) VALUES ($1, $2, 'Owner') RETURNING id`,
		[GROUP.id, EMAIL]
	);
	memberId = rows[0].id;
});

after(async () => {
	if (!pool) return;
	await pool.query('DELETE FROM audit_event WHERE group_id = $1', [GROUP.id]);
	await pool.query('DELETE FROM "group" WHERE id = $1', [GROUP.id]);
	await pool.query('DELETE FROM member_avatar WHERE email_md5 = $1', [emailMd5(EMAIL)]);
	await pool.end();
});

test('B40.3: with an avatar-role field, each put and delete leaves exactly one avatar audit row', opts, async () => {
	assert.equal(await call('POST'), 200);
	const put = await state();
	assert.ok(put.bytes);
	assert.match(put.field ?? '', /^https:\/\/dir\.example\.org\/avatar\//);
	assert.deepEqual(put.audits, [['member.avatar-replaced', OWNER.subject, GROUP.id]]);

	assert.equal(await call('DELETE'), 200);
	const gone = await state();
	assert.equal(gone.bytes, null);
	assert.equal(gone.field, null);
	assert.deepEqual(gone.audits, [
		['member.avatar-replaced', OWNER.subject, GROUP.id],
		['member.avatar-removed', OWNER.subject, GROUP.id]
	]);
});

test('B40.3: with an avatar-role field, a failed audit insert rolls back the photo and the URL', opts, async () => {
	assert.equal(await call('POST', 30), 200);
	const kept = await state();

	failAudit = true;
	await assert.rejects(call('POST', 220), /injected audit failure/);
	assert.deepEqual(await state(), kept, 'the replacement committed without its audit row');
	await assert.rejects(call('DELETE'), /injected audit failure/);
	assert.deepEqual(await state(), kept, 'the removal committed without its audit row');
});
