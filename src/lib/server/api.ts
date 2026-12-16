// The request boundary of /api/v1/groups/[slug]/*.
//
// Authentication reads `Authorization: Bearer` and nothing else. The session
// cookie is never consulted, so a signed-in browser cannot be ridden into
// these routes by a cross-site request: the browser attaches the cookie, but
// it cannot attach a token it does not hold.

import type { Group } from '$lib/server/groups';
import { getGroupById } from '$lib/server/groups';
import { memberRef } from '$lib/group-nav';
import type { Member } from '$lib/server/members';
import { emailMd5 } from '$lib/server/avatars';
import { rateLimitKey, rateLimited } from '$lib/server/rate-limit';
import {
	touchApiToken,
	verifyApiToken,
	type ApiScope,
	type VerifiedToken
} from '$lib/server/api-tokens';
import { log } from '$lib/server/log';

// Per token, fixed window. A script polling the queue every few seconds stays
// well under it; a runaway loop does not get to walk the directory unbounded.
export const API_RATE = { max: 120, windowSeconds: 60 } as const;

export function apiJson(
	status: number,
	body: unknown,
	headers: Record<string, string> = {}
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'content-type': 'application/json',
			// Member data: never cached by anything between here and the caller.
			'cache-control': 'private, no-store, max-age=0',
			...headers
		}
	});
}

// One body for every authentication failure, the same one the auth hook sends
// for /api/ paths, so a response never says which check refused it.
const unauthorized = () =>
	apiJson(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });

export type ApiCaller = { group: Group; token: VerifiedToken };

// Order matters, and each step is the one the requirement names:
// the token authenticates first, and it authenticates for its own group only.
// The group is resolved from the token, never from the URL, so a slug the
// token is not bound to gets the same 401 whether or not it names a group: a
// token for one group cannot probe which other slugs exist. Only a caller
// bound to the slug learns that its group is inactive (404). Then the rate
// limit, spent only by a holder of the token, so a stranger who learns a
// token's id cannot exhaust its bucket. Then the scope.
export async function authenticateApi(
	request: Request,
	slug: string,
	scope: ApiScope
): Promise<ApiCaller | Response> {
	const header = request.headers.get('authorization') ?? '';
	const m = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
	const token = m ? await verifyApiToken(m[1]) : null;
	if (!token) return unauthorized();

	const group = await getGroupById(token.groupId);
	if (!group || group.slug !== slug) return unauthorized();
	if (group.status !== 'active') return apiJson(404, { error: 'not_found' });

	if (
		await rateLimited(rateLimitKey('api-token', token.id), API_RATE.max, API_RATE.windowSeconds)
	) {
		return apiJson(
			429,
			{ error: 'rate_limited' },
			{ 'retry-after': String(API_RATE.windowSeconds) }
		);
	}
	if (!token.scopes.includes(scope)) return apiJson(403, { error: 'insufficient_scope' });

	try {
		await touchApiToken(token.id);
	} catch (e) {
		log.warn('api-token.touch-failed', { tokenId: token.id, error: e as Error });
	}
	return { group, token };
}

// Who a token-authenticated write is recorded as. The subject names the token
// by id, since no person is behind the request; the name rides in `meta`, so
// the audit trail reads as the admin who minted it labeled it.
export function apiActor(token: VerifiedToken) {
	return {
		actor: { actorSubject: `token:${token.id}`, actorEmail: null },
		meta: { tokenName: token.name }
	};
}

export type DirectoryEntry = {
	id: string;
	ref: string;
	name: string | null;
	city: string | null;
	avatarId: string | null;
};

// What the directory shows an admin for one member: name, city and photo,
// plus the ids a profile URL is built from. Nothing from `data` or
// `private_data`, and no address.
export function directoryEntry(
	m: Pick<Member, 'id' | 'username' | 'name' | 'city' | 'email'>,
	avatarIds: Map<string, string>
): DirectoryEntry {
	return {
		id: m.id,
		ref: memberRef(m),
		name: m.name,
		city: m.city,
		avatarId: (m.email && avatarIds.get(emailMd5(m.email))) || null
	};
}
