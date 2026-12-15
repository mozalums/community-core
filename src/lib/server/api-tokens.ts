// Per-group bearer tokens for /api/v1, minted on Admin > API tokens.
//
// A token reads `cc_{id}_{secret}`. The id finds the row; the secret is 32
// random bytes, base64url, and only its SHA-256 is stored, so a database dump
// or a backup holds nothing a request can present. The plaintext exists once,
// in the create response, and is never logged: every log line here names the
// token by id.
//
// What a token reaches is fixed in code, not in this table: the member
// directory and the membership request queue, and nothing that could widen a
// token's own access (grants, token management, import, landing, repo access,
// the audit trail). A leaked read-write token can approve requests; it cannot
// mint another token or make anyone an admin.

import crypto from 'node:crypto';
import { query, withTransaction } from '$lib/server/postgres';
import { auditIn, type AuditEntry } from '$lib/server/audit-core';
import { log } from '$lib/server/log';

export type ApiScope = 'read' | 'write';

// What the admin picks from. Each level is the scope set it stores, so a
// finer scope later is a new entry here and a new value in the column's CHECK.
export const API_TOKEN_LEVELS = {
	read: ['read'],
	'read-write': ['read', 'write']
} as const satisfies Record<string, readonly ApiScope[]>;
export type ApiTokenLevel = keyof typeof API_TOKEN_LEVELS;

export function isApiTokenLevel(v: unknown): v is ApiTokenLevel {
	return typeof v === 'string' && Object.hasOwn(API_TOKEN_LEVELS, v);
}

export const API_TOKEN_NAME_MAX = 100;

export type ApiToken = {
	id: string;
	name: string;
	scopes: ApiScope[];
	createdBy: string | null;
	createdAt: Date;
	lastUsedAt: Date | null;
	revokedAt: Date | null;
};

type Actor = Pick<AuditEntry, 'actorSubject' | 'actorEmail'>;
type GroupRef = { id: string; slug: string };

type TokenRow = {
	id: string;
	name: string;
	scopes: ApiScope[];
	created_by: string | null;
	created_at: Date;
	last_used_at: Date | null;
	revoked_at: Date | null;
};

const COLS = 'id, name, scopes, created_by, created_at, last_used_at, revoked_at';

function mapToken(r: TokenRow): ApiToken {
	return {
		id: r.id,
		name: r.name,
		scopes: r.scopes,
		createdBy: r.created_by,
		createdAt: r.created_at,
		lastUsedAt: r.last_used_at,
		revokedAt: r.revoked_at
	};
}

const SECRET_BYTES = 32;
// 32 bytes is 43 base64url characters, unpadded. The id is a lowercase uuid
// because that is how Postgres prints one and how this module formats it.
const TOKEN_PATTERN =
	/^cc_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

// The hash covers the secret as text, so only the exact string minted is
// accepted: decoding first would let the spare bits of the last base64url
// character spell the same secret four ways.
export function hashSecret(secret: string): Buffer {
	return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function parseApiToken(raw: string): { id: string; secret: string } | null {
	const m = TOKEN_PATTERN.exec(raw);
	return m ? { id: m[1], secret: m[2] } : null;
}

export async function listApiTokens(groupId: string): Promise<ApiToken[]> {
	const { rows } = await query<TokenRow>(
		`SELECT ${COLS} FROM api_token WHERE group_id = $1 ORDER BY created_at DESC, id`,
		[groupId]
	);
	return rows.map(mapToken);
}

// The returned plaintext is the only copy there will ever be. The caller shows
// it once and keeps it out of every log and audit row.
export async function createApiToken(
	group: GroupRef,
	input: { name: string; level: ApiTokenLevel },
	actor: Actor
): Promise<{ token: ApiToken; plaintext: string }> {
	const id = crypto.randomUUID();
	const secret = crypto.randomBytes(SECRET_BYTES).toString('base64url');
	const scopes = [...API_TOKEN_LEVELS[input.level]];
	const token = await withTransaction(async (client) => {
		const { rows } = await client.query<TokenRow>(
			`INSERT INTO api_token (id, group_id, name, secret_hash, scopes, created_by)
			 VALUES ($1, $2, $3, $4, $5::text[], $6)
			 RETURNING ${COLS}`,
			[id, group.id, input.name, hashSecret(secret), scopes, actor.actorSubject ?? null]
		);
		await auditIn(client, {
			...actor,
			category: 'authz',
			action: 'api-token.created',
			groupId: group.id,
			groupSlug: group.slug,
			targetId: id,
			meta: { tokenName: input.name, scopes }
		});
		return mapToken(rows[0]);
	});
	log.info('api-token.created', { groupId: group.id, tokenId: id, scopes });
	return { token, plaintext: `cc_${id}_${secret}` };
}

// Null when no live token by that id belongs to the group: an unknown id, one
// from another group, or one already revoked.
export async function revokeApiToken(
	group: GroupRef,
	id: string,
	actor: Actor
): Promise<ApiToken | null> {
	const token = await withTransaction(async (client) => {
		const { rows } = await client.query<TokenRow>(
			`UPDATE api_token SET revoked_at = now()
			  WHERE id = $1 AND group_id = $2 AND revoked_at IS NULL
			RETURNING ${COLS}`,
			[id, group.id]
		);
		if (!rows[0]) return null;
		await auditIn(client, {
			...actor,
			category: 'authz',
			action: 'api-token.revoked',
			groupId: group.id,
			groupSlug: group.slug,
			targetId: id,
			meta: { tokenName: rows[0].name, scopes: rows[0].scopes }
		});
		return mapToken(rows[0]);
	});
	if (token) log.info('api-token.revoked', { groupId: group.id, tokenId: id });
	return token;
}

export type VerifiedToken = { id: string; groupId: string; name: string; scopes: ApiScope[] };

// A stand-in for a missing row, so an unknown id still costs a constant-time
// comparison and answers like a wrong secret.
const NO_HASH = Buffer.alloc(32);

// Every refusal is the same null: a malformed string, an unknown id, a wrong
// secret and a revoked token are indistinguishable to the caller, and so to
// whoever is guessing. The row is read on every call, so a revocation applies
// to the next request.
export async function verifyApiToken(raw: string): Promise<VerifiedToken | null> {
	const parsed = parseApiToken(raw);
	if (!parsed) return null;
	const { rows } = await query<{
		id: string;
		group_id: string;
		name: string;
		scopes: ApiScope[];
		secret_hash: Buffer;
		revoked_at: Date | null;
	}>(`SELECT id, group_id, name, scopes, secret_hash, revoked_at FROM api_token WHERE id = $1`, [
		parsed.id
	]);
	const row = rows[0];
	const stored = row?.secret_hash?.length === 32 ? row.secret_hash : NO_HASH;
	const match = crypto.timingSafeEqual(stored, hashSecret(parsed.secret));
	if (!row || !match || row.revoked_at) return null;
	return { id: row.id, groupId: row.group_id, name: row.name, scopes: row.scopes };
}

// At most one write a minute per token: the predicate makes every other call
// in that minute a no-op that touches no row.
export async function touchApiToken(id: string): Promise<void> {
	await query(
		`UPDATE api_token SET last_used_at = now()
		  WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
		[id]
	);
}
