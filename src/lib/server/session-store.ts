import crypto from 'node:crypto';
import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import { APP_APEX_DOMAIN } from '$lib/site';
import { denyKey } from './redact';
import { redis } from './redis';
import { SESSION_TTL, sessionExpired } from './session-lifetime';
import { GATE_COOKIE_NAME } from './site-gate';

const PREFIX = (env.LOREM_REDIS_PREFIX || 'lorem-prod').replace(/:$/, '');
// Every key holding or indexing a session id lives under one generation
// segment. Sessions minted when the cookie was scoped to the whole apex sit
// under the bare prefix, where any host under the apex may have read the id,
// and nothing here reads them: a client that replays one of those ids under
// the current cookie name finds no session. A future change that has to
// disown every outstanding session moves this segment again.
const SESSION_KEYSPACE = `${PREFIX}:host`;
const SESSION_PREFIX = `${SESSION_KEYSPACE}:session:`;
const REFRESH_PREFIX = `${SESSION_KEYSPACE}:refresh:`;
const REFRESH_LOCK_PREFIX = `${SESSION_KEYSPACE}:refresh-lock:`;
const USER_SESSIONS_PREFIX = `${SESSION_KEYSPACE}:usersessions:`;

export { SESSION_TTL }; // decided in ./session-lifetime
const REFRESH_LOCK_TTL = 30; // seconds

export const DEFAULT_SESSION_COOKIE_NAME = 'community_session';

// Cookies earlier builds set and this one expires wherever a browser still
// presents them (hooks.server.ts). A session under either name would be
// expired on every response, so both stay reserved for as long as they are
// listed here.
export const RETIRED_COOKIE_NAMES = ['community_utm', 'community_cohort'] as const;

const RESERVED_COOKIE_NAMES: ReadonlyMap<string, string> = new Map([
	[GATE_COOKIE_NAME, 'the site gate'],
	...RETIRED_COOKIE_NAMES.map((name) => [name, 'the retired-cookie cleanup'] as const)
]);

// RFC 6265 takes a cookie name to be an RFC 2616 token: visible ASCII with no
// separators.
const COOKIE_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Outside dev the session cookie is host-only and `__Host-` prefixed, so the
// browser sends it to this host alone and refuses one of the same name that
// another host under the apex tries to scope to the whole domain. Dev serves
// plain http, where the cookie cannot be Secure and the prefix requires it.
const HOST_PREFIX = '__Host-';

/**
 * Reads SESSION_COOKIE_NAME. Outside dev a configured name must carry the
 * `__Host-` prefix: a name without it is one only a cookie with a `Domain`
 * attribute needs, and leaves this host open to a same-named cookie planted by
 * any other host under the apex. In dev no prefix is accepted.
 *
 * Throws rather than falling back, as `parseGateConfig` does: a browser drops
 * a `Set-Cookie` it considers invalid without telling the server, so a bad
 * name would otherwise surface as sign-in looping with nothing in the log.
 *
 * Only an absent variable takes the default, and the value is never trimmed. A
 * blank or padded line in an env file is a name somebody meant to set, and
 * repairing it to the default would hide the mistake.
 */
export function parseSessionCookieName(
	env: Record<string, string | undefined>,
	isDev: boolean
): string {
	const fallback = isDev
		? DEFAULT_SESSION_COOKIE_NAME
		: `${HOST_PREFIX}${DEFAULT_SESSION_COOKIE_NAME}`;
	const name = env.SESSION_COOKIE_NAME;
	if (name === undefined) return fallback;
	if (!COOKIE_TOKEN.test(name)) {
		throw new Error(
			`SESSION_COOKIE_NAME must be an RFC 6265 cookie token (letters, digits and !#$%&'*+-.^_\`|~, with no spaces or blank value), got ${JSON.stringify(name)}. Remove the variable to use '${fallback}'`
		);
	}
	// Browsers match the prefixes without regard to case.
	const prefixed = /^__(host|secure)-/i.test(name);
	if (isDev && prefixed) {
		throw new Error(
			`SESSION_COOKIE_NAME must not begin with '__Host-' or '__Secure-' in dev: the dev session cookie is not Secure, which both prefixes require, so browsers would drop it. Got '${name}'`
		);
	}
	if (!isDev && !name.startsWith(HOST_PREFIX)) {
		throw new Error(
			`SESSION_COOKIE_NAME must begin with '__Host-' outside dev: the session cookie is host-only, and a name without the prefix is one only a cookie with a Domain attribute needs. Got '${name}'${prefixed ? '' : `; try '${HOST_PREFIX}${name}'`}`
		);
	}
	const holder = RESERVED_COOKIE_NAMES.get(isDev ? name : name.slice(HOST_PREFIX.length));
	if (holder) {
		throw new Error(
			`SESSION_COOKIE_NAME must not be '${name}': ${holder} already uses that cookie name`
		);
	}
	return name;
}

export const SESSION_COOKIE_NAME = parseSessionCookieName(env, dev);

/**
 * The session cookie earlier builds set outside dev: the same name without the
 * prefix, scoped to `.<apex>`. Nothing reads it, and hooks.server.ts expires it
 * wherever a browser still presents it, or the browser goes on sending a dead
 * session id to every host under the apex. Absent in dev, whose cookie was
 * always host-only, and for a configured name of `__Host-` alone, which leaves
 * no name to have set.
 */
export const APEX_SESSION_COOKIE_NAME = dev
	? null
	: SESSION_COOKIE_NAME.slice(HOST_PREFIX.length) || null;

// The attributes the apex-scoped cookies were set with. A deletion has to name
// the same Domain, or the browser takes it for a different cookie.
export const APEX_COOKIE_OPTIONS = {
	path: '/',
	httpOnly: true,
	secure: true,
	sameSite: 'lax' as const,
	domain: `.${APP_APEX_DOMAIN}`
};

// A log or audit context keyed by the cookie's own name holds the session id.
denyKey(SESSION_COOKIE_NAME);
if (APEX_SESSION_COOKIE_NAME) denyKey(APEX_SESSION_COOKIE_NAME);

// No Domain attribute: the cookie goes back to the host that set it and no
// other. Deleting it must pass these same options to cookies.delete.
export const SESSION_COOKIE_OPTIONS = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax' as const
};

export type SessionUser = {
	id: string;
	subject: string;
	email: string;
	name: string;
	image: string;
};

/**
 * How and when the session's holder proved who they are, recorded at mint.
 * Absent on sessions minted before it existed, which were all magic links.
 */
export type SessionAuth = {
	method: 'magic-link' | 'passkey' | 'email-change';
	at: number;
};

export type SessionData = {
	user: SessionUser;
	accessToken: string;
	idToken: string;
	expiresAt: number;
	profile: Record<string, unknown>;
	auth?: SessionAuth;
};

export function generateSessionId(): string {
	return crypto.randomUUID();
}

export async function createSession(data: SessionData): Promise<string> {
	const sessionId = generateSessionId();
	await redis.set(`${SESSION_PREFIX}${sessionId}`, data, { ex: SESSION_TTL });
	// Index the session under its subject so every session for a user can be
	// revoked at once (e.g. when an admin denies their membership request).
	const subject = data.user?.subject;
	if (subject) {
		const idx = `${USER_SESSIONS_PREFIX}${subject}`;
		await redis.sadd(idx, sessionId);
		await redis.expire(idx, SESSION_TTL);
	}
	return sessionId;
}

export async function getSession(
	sessionId: string | null | undefined
): Promise<SessionData | null> {
	if (!sessionId) return null;
	const session = (await redis.get(`${SESSION_PREFIX}${sessionId}`)) as SessionData | null;
	if (!session) return null;
	if (sessionExpired(session)) {
		await deleteSession(sessionId);
		return null;
	}
	return session;
}

export async function updateSession(sessionId: string, data: SessionData): Promise<void> {
	await redis.set(`${SESSION_PREFIX}${sessionId}`, data, { ex: SESSION_TTL });
}

export async function deleteSession(sessionId: string): Promise<void> {
	await Promise.all([
		redis.del(`${SESSION_PREFIX}${sessionId}`),
		redis.del(`${REFRESH_PREFIX}${sessionId}`)
	]);
}

// Revoke every session for a subject (email:<addr>) — used when a membership
// request is denied, to sign that person out. Returns the count found in the
// index. Only sessions created after this indexing shipped are covered; older
// ones simply lapse at their TTL.
export async function deleteUserSessions(subject: string): Promise<number> {
	const idx = `${USER_SESSIONS_PREFIX}${subject}`;
	const ids = ((await redis.smembers(idx)) as string[]) ?? [];
	const keys = ids.flatMap((id) => [`${SESSION_PREFIX}${id}`, `${REFRESH_PREFIX}${id}`]);
	if (keys.length) await redis.del(...keys);
	await redis.del(idx);
	return ids.length;
}

export async function setRefreshToken(sessionId: string, refreshToken: string): Promise<void> {
	await redis.set(`${REFRESH_PREFIX}${sessionId}`, refreshToken, { ex: SESSION_TTL });
}

export async function getRefreshToken(
	sessionId: string | null | undefined
): Promise<string | null> {
	if (!sessionId) return null;
	const token = (await redis.get(`${REFRESH_PREFIX}${sessionId}`)) as string | null;
	return token || null;
}

export async function getSessionAndRefreshToken(
	sessionId: string | null | undefined
): Promise<{ session: SessionData | null; refreshToken: string | null }> {
	if (!sessionId) return { session: null, refreshToken: null };
	const pipeline = redis.pipeline();
	pipeline.get(`${SESSION_PREFIX}${sessionId}`);
	pipeline.get(`${REFRESH_PREFIX}${sessionId}`);
	const [session, refreshToken] = (await pipeline.exec()) as [SessionData | null, string | null];
	if (sessionExpired(session)) {
		await deleteSession(sessionId);
		return { session: null, refreshToken: null };
	}
	return { session, refreshToken: refreshToken || null };
}

export async function updateSessionAndRefreshToken(
	sessionId: string,
	session: SessionData,
	refreshToken: string | null
): Promise<void> {
	const pipeline = redis.pipeline();
	pipeline.set(`${SESSION_PREFIX}${sessionId}`, session, { ex: SESSION_TTL });
	if (refreshToken) {
		pipeline.set(`${REFRESH_PREFIX}${sessionId}`, refreshToken, { ex: SESSION_TTL });
	}
	await pipeline.exec();
}

// Mutex so concurrent requests on the same session don't all try to refresh
// the access token at once.
export async function acquireRefreshLock(sessionId: string): Promise<boolean> {
	const result = await redis.set(`${REFRESH_LOCK_PREFIX}${sessionId}`, '1', {
		nx: true,
		ex: REFRESH_LOCK_TTL
	});
	return result === 'OK';
}

export async function releaseRefreshLock(sessionId: string): Promise<void> {
	await redis.del(`${REFRESH_LOCK_PREFIX}${sessionId}`);
}
