// The two GitHub calls of the link flow, and the two Redis counters around
// them: the per-member cap on starting it and the spent-code ledger.

import { site } from '$skin/skin.yaml';
import { FLOW_TTL_SECONDS, type GithubOAuthClient } from '$lib/server/github-link';
import { hashId, rateLimitKey, rateLimited } from '$lib/server/rate-limit';
import { redis } from '$lib/server/redis';

const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';
const TIMEOUT_MS = 5000;

export const CONNECT_MAX = 10;
const CONNECT_WINDOW_SECONDS = 60 * 60;

export function connectRateLimited(memberId: string): Promise<boolean> {
	return rateLimited(rateLimitKey('github-connect', memberId), CONNECT_MAX, CONNECT_WINDOW_SECONDS);
}

// GitHub refuses a code it has already exchanged, but only once the exchange
// is attempted; spending it here first refuses a replay without a round trip
// and without trusting that the cookie was deleted.
export async function spendCode(code: string): Promise<boolean> {
	const key = rateLimitKey('github-code', hashId(code));
	return (await redis.set(key, '1', { ex: FLOW_TTL_SECONDS, nx: true })) === 'OK';
}

export type GithubAccount = { id: string; login: string };

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

async function getJson(url: string, init: RequestInit): Promise<{ ok: boolean; body: unknown }> {
	const res = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(TIMEOUT_MS),
		redirect: 'error'
	});
	return { ok: res.ok, body: await res.json().catch(() => null) };
}

// The token never leaves this function: not returned, not stored, not logged.
export async function readGithubAccount(
	client: GithubOAuthClient,
	code: string,
	verifier: string,
	redirectUri: string
): Promise<GithubAccount | 'reused' | 'github'> {
	try {
		const exchange = await getJson(TOKEN_URL, {
			method: 'POST',
			headers: {
				accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({
				client_id: client.clientId,
				client_secret: client.clientSecret,
				code,
				redirect_uri: redirectUri,
				code_verifier: verifier
			}).toString()
		});
		const grant = exchange.body as { access_token?: unknown; error?: unknown } | null;
		if (grant?.error === 'bad_verification_code') return 'reused';
		if (!exchange.ok || typeof grant?.access_token !== 'string' || !grant.access_token) {
			return 'github';
		}
		const user = await getJson(USER_URL, {
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${grant.access_token}`,
				'x-github-api-version': '2022-11-28',
				'user-agent': site.domain
			}
		});
		const u = user.body as { id?: unknown; login?: unknown } | null;
		if (
			!user.ok ||
			!Number.isSafeInteger(u?.id) ||
			(u!.id as number) <= 0 ||
			typeof u?.login !== 'string' ||
			!LOGIN.test(u.login)
		) {
			return 'github';
		}
		return { id: String(u.id), login: u.login };
	} catch {
		return 'github';
	}
}
