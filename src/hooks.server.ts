import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import { sequence } from '@sveltejs/kit/hooks';
import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit';
import { GROUP_GATED_ROUTE } from '$lib/group-nav';
import { log } from '$lib/server/log';
import { assertSkinAtBoot } from '$lib/skin/load';
import builtSkin from '$skin/skin.yaml?raw';
import { assertMailConfig } from '$lib/server/mail';
import { PASSKEYS_ENABLED } from '$lib/server/passkeys';
import {
	GITHUB_CALLBACK_ROUTE,
	GITHUB_LINK_ENABLED,
	assertGithubLinkConfig,
	isGithubCallback
} from '$lib/server/github-link';
import { assertRepoAccessConfig } from '$lib/server/github-app';
import { startRepoAccessSync } from '$lib/server/repo-access';
import { repo_access } from '$skin/skin.yaml';
import { ensureSchema } from '$lib/server/schema';
import { startAuditPruner } from '$lib/server/audit';
import { securityHeaders } from '$lib/server/security-headers';
import {
	APEX_COOKIE_OPTIONS,
	APEX_SESSION_COOKIE_NAME,
	RETIRED_COOKIE_NAMES,
	SESSION_COOKIE_NAME,
	SESSION_COOKIE_OPTIONS,
	getSession,
	type SessionData
} from '$lib/server/session-store';
import { GATE_COOKIE_NAME, createSiteGate, parseGateConfig } from '$lib/server/site-gate';
import { APP_BASE_URL } from '$lib/site';

function setLocalsSession(event: Parameters<Handle>[0]['event'], session: SessionData | null) {
	if (!session) {
		event.locals.session = null;
		event.locals.user = null;
		return;
	}
	event.locals.session = session;
	event.locals.user = session.user;
}

// Earlier builds set these two on every visitor for a year. Nothing reads them,
// so a browser still holding one gets it expired, with the Path, SameSite and
// Secure it was set with: a deletion that differs in any of them names a
// different cookie and the old one stays.
//
// Two registrations, because neither reaches every response on its own.
// SvelteKit copies `event.cookies` onto resolved responses and onto redirects
// thrown out of `handle` (authorization's 303 to /login), but not onto a
// Response an inner hook returns without resolving, which is how siteGate
// answers. Whatever the returned response still lacks is appended by hand.
const RETIRED_COOKIE_OPTIONS = {
	path: '/',
	httpOnly: true,
	sameSite: 'strict',
	secure: !dev
} as const;

// Earlier builds scoped the session and gate cookies to `.<apex>`, so every
// host under it was sent them. This build reads neither name; a browser still
// presenting one is sent an expiry carrying the old Domain, the only deletion
// it matches. The gate's name is fixed, so its expiry does not wait on the
// session having had an earlier name. Dev still sets the gate under its own
// name and never scoped either one.
const APEX_SCOPED_COOKIE_NAMES = dev
	? []
	: [GATE_COOKIE_NAME, ...(APEX_SESSION_COOKIE_NAME ? [APEX_SESSION_COOKIE_NAME] : [])];

const expireRetiredCookies: Handle = async ({ event, resolve }) => {
	const held = RETIRED_COOKIE_NAMES.filter((name) => event.cookies.get(name) !== undefined);
	const apexHeld = APEX_SCOPED_COOKIE_NAMES.filter((name) => event.cookies.get(name) !== undefined);
	for (const name of held) event.cookies.delete(name, RETIRED_COOKIE_OPTIONS);
	for (const name of apexHeld) event.cookies.delete(name, APEX_COOKIE_OPTIONS);
	const response = await resolve(event);
	const lines = response.headers.getSetCookie();
	const sent = new Set(lines.map((line) => line.slice(0, line.indexOf('='))));
	for (const name of held) {
		if (sent.has(name)) continue;
		response.headers.append(
			'set-cookie',
			`${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict${dev ? '' : '; Secure'}`
		);
	}
	for (const name of apexHeld) {
		if (lines.some((line) => line.startsWith(`${name}=`) && /;\s*Domain=/i.test(line))) continue;
		response.headers.append(
			'set-cookie',
			`${name}=; Domain=${APEX_COOKIE_OPTIONS.domain}; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`
		);
	}
	return response;
};

// SvelteKit's own check compares `Origin` only on form content types, so a JSON
// or untyped POST from any other origin, a sibling subdomain included, would
// reach its handler on `SameSite=Lax` alone, and Lax treats every `*.<apex>`
// host as the same site. This compares every unsafe method, whatever its body,
// and is the only origin check: SvelteKit's is off (svelte.config.js).
//
// The origin compared against is the configured one, never the request's
// `Host`: a client that forges `Host` must not be able to make its own origin
// match, under `vite dev` included. ORIGIN goes through adapter-node's own
// parse (`parse_origin`: trim, then `URL.origin`), so `:443` or an uppercase
// host names the origin the adapter serves rather than a string no browser
// sends; a value the adapter would refuse matches nothing. With ORIGIN unset,
// `vite dev` trusts the address vite.config.ts pins it to, and everything else
// the canonical www URL.
//
// A request carrying neither header is not a browser's, and holds no cookie a
// browser would have attached for it, except on a form content type: SvelteKit
// refused those without an Origin before its own check was switched off for
// the bearer API (svelte.config.js), and this keeps that refusal, outside
// `vite dev` as SvelteKit did.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SAME_SITE_FETCH = new Set(['same-origin', 'none']);
const FORM_CONTENT_TYPES = new Set([
	'application/x-www-form-urlencoded',
	'multipart/form-data',
	'text/plain',
	'application/x-sveltekit-formdata'
]);

function formContentType(request: Request): boolean {
	const type = request.headers.get('content-type')?.split(';', 1)[0].trim() ?? '';
	return FORM_CONTENT_TYPES.has(type.toLowerCase());
}
const DEV_SERVER_ORIGIN = 'http://localhost:5870';

function trustedOrigin(): string | null {
	const configured = env.ORIGIN?.trim();
	if (!configured) return dev ? DEV_SERVER_ORIGIN : new URL(APP_BASE_URL).origin;
	try {
		const url = new URL(configured);
		return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
	} catch {
		return null;
	}
}

// The bearer API under /api/v1/groups/[slug]/ authenticates from the
// `Authorization` header alone (src/lib/server/api.ts). The browser controls
// below exist to stop a cookie being ridden or to demand a cookie, and neither
// applies to a credential a browser never attaches on its own: a cross-site
// page cannot set `Authorization` without a CORS preflight this app never
// answers. So these handlers skip the origin check, the site gate and the
// session load, and answer their own JSON 401 to a cookie-only request rather
// than a text 403 or the gate's HTML page. Matched on the resolved route id,
// so the skip reaches exactly these handlers and no path rerouted elsewhere.
const BEARER_API_ROUTE = /^\/api\/v1\/groups\/\[slug\]\//;

function bearerApi(event: Parameters<Handle>[0]['event']): boolean {
	return BEARER_API_ROUTE.test(event.route.id ?? '');
}

function browserOnly(handle: Handle): Handle {
	return (input) => (bearerApi(input.event) ? input.resolve(input.event) : handle(input));
}

const originCheck: Handle = async ({ event, resolve }) => {
	if (SAFE_METHODS.has(event.request.method)) return resolve(event);
	const origin = event.request.headers.get('origin');
	const fetchSite = event.request.headers.get('sec-fetch-site');
	const refused =
		origin !== null
			? origin !== trustedOrigin()
			: (fetchSite !== null && !SAME_SITE_FETCH.has(fetchSite)) ||
				(!dev && formContentType(event.request));
	if (!refused) return resolve(event);
	log.warn('security.origin-refused', {
		path: event.url.pathname,
		origin,
		secFetchSite: fetchSite
	});
	return new Response('Cross-site request refused', {
		status: 403,
		headers: { 'content-type': 'text/plain; charset=utf-8' }
	});
};

// Loads the session from Redis (keyed by the `SESSION_COOKIE_NAME` cookie) and stashes it
// on `event.locals.session` + `event.locals.user`.
//
// The log calls below pass `sessionId` raw and it leaves as a truncated sha256:
// it is a denied key in `$lib/server/log.ts`, which digests every value under it
// before emit. That string is the whole credential (`getSession` exchanges it for
// the user with no second factor), so the digest is what makes these lines safe
// to ship off the host while still following one visitor across them.
const sessionLoader: Handle = async ({ event, resolve }) => {
	const sessionId = bearerApi(event) ? undefined : event.cookies.get(SESSION_COOKIE_NAME);
	event.locals.sessionId = sessionId || null;
	event.locals.session = null;
	event.locals.user = null;

	if (sessionId) {
		try {
			const session = await getSession(sessionId);
			if (session) {
				setLocalsSession(event, session);
				log.debug('auth.session.loaded', {
					sessionId,
					subject: session.user.subject,
					expiresAt: session.expiresAt
				});
			} else {
				// Clear the spent cookie, or the browser presents it on every later
				// request and goes on believing it is signed in. A sign-in later in
				// this request still wins: the cookie jar is keyed by name.
				event.cookies.delete(SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
				event.locals.sessionId = null;
				log.warn('auth.session.miss', { sessionId, path: event.url.pathname });
			}
		} catch (e) {
			log.error('auth.session.load-error', {
				sessionId,
				path: event.url.pathname,
				error: e as Error
			});
		}
	}

	return resolve(event);
};

// Hook-layer auth gate (defense-in-depth). Any signed-in user is required for
// a group's members/admin surfaces; the *membership* and *group-admin* checks
// need a per-group DB lookup and live in `group/[slug]/+layout.server.ts`.
//
// Matched on `event.route.id`, NOT `event.url.pathname` — the default group's
// clean root URLs (/members, /admin, …) are reroute-mapped onto these routes,
// so the path no longer carries the /group/<slug> prefix but the resolved
// route id always does. Route ids look like `/group/[slug]/members`.
// GROUP_GATED_ROUTE lives in $lib/group-nav so the group layout's
// bfcache-restore reload gates on the exact same set of routes.
const ADMIN_GATED = /^\/group\/\[slug\]\/admin(\/|$)/;

const AUTH_RULES: { match: (id: string) => boolean; level: 'auth' }[] = [
	{ match: (id) => GROUP_GATED_ROUTE.test(id), level: 'auth' }
];

function denyResponse(path: string, status: 401 | 403): Response {
	if (path.startsWith('/api/')) {
		return new Response(JSON.stringify({ error: status === 401 ? 'unauthorized' : 'forbidden' }), {
			status,
			headers: { 'content-type': 'application/json' }
		});
	}
	if (status === 401) {
		throw redirect(303, `/login?callbackUrl=${encodeURIComponent(path)}`);
	}
	return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
}

// With passkeys or GitHub linking switched off these routes do not exist, for
// every caller and every method. The 404 is answered here rather than by the
// handlers' own guards because `resolve` dispatches on method first: a method
// the route does not export gets a 405 and an `Allow` header naming the ones
// it does, before any handler runs. Returned rather than thrown, so the response still passes
// back through noStoreGated and securityHeaders.
const PASSKEY_ROUTES = new Set(['/(auth)/auth/passkey', '/group/[slug]/members/[id]/passkeys']);
const GITHUB_LINK_ROUTES = new Set(['/group/[slug]/members/[id]/github/connect', GITHUB_CALLBACK_ROUTE]);

function featureOff(method: string): Response {
	return new Response(method === 'HEAD' ? null : 'Not found', {
		status: 404,
		headers: { 'content-type': 'text/plain; charset=utf-8' }
	});
}

const authorization: Handle = async ({ event, resolve }) => {
	const routeId = event.route.id ?? '';
	if (!PASSKEYS_ENABLED && PASSKEY_ROUTES.has(routeId)) return featureOff(event.request.method);
	if (!GITHUB_LINK_ENABLED && GITHUB_LINK_ROUTES.has(routeId)) {
		return featureOff(event.request.method);
	}
	const rule = AUTH_RULES.find((r) => r.match(routeId));
	// A guest on the GitHub callback is a member whose session ended while they
	// were on GitHub. The callback refuses them in a sentence before reading
	// anything; a login bounce would drop the code and say nothing.
	const guestCallback = isGithubCallback(routeId);
	if (rule && !event.locals.user && !guestCallback) {
		// The clean URL the visitor actually sees, not the route id.
		const path = event.url.pathname;
		// Admin surfaces: bounce guests to the homepage login modal with the
		// destination in ?next=, so an admin's pasted link lands after sign-in. A
		// signed-in non-admin gets a 403 from the admin pages instead. Members and
		// API keep the plain /login (or JSON) response.
		if (!path.startsWith('/api/') && ADMIN_GATED.test(routeId)) {
			throw redirect(303, `/?login=1&next=${encodeURIComponent(path)}`);
		}
		return denyResponse(path, 401);
	}
	return resolve(event);
};

// Cache-Control for the auth-gated surfaces (members directory/profiles + admin).
// These render member PII, so they must never be cached — by the browser (incl.
// bfcache, so a shared machine can't Back into them after logout), by a CDN, or
// by anything. Matched on route.id (covers the reroute-mapped clean URLs too) via
// GROUP_GATED_ROUTE (= members|admin), and set in the response phase so it
// overrides defaults. The public marketing pages and /avatar keep their own caching.
const noStoreGated: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	if (GROUP_GATED_ROUTE.test(event.route.id ?? '')) {
		response.headers.set('cache-control', 'private, no-store, max-age=0');
	}
	return response;
};

// Static-asset cache control. SvelteKit hashes its own bundle artifacts
// under `_app/immutable/*` and gets a year+immutable header automatically;
// our hand-authored static files (fonts, favicon, robots, imgs) need a
// header set explicitly. Paths are matched on the request URL — we never
// touch dynamic routes.
const STATIC_CACHE_RULES: { match: (p: string) => boolean; value: string }[] = [
	{ match: (p) => p.startsWith('/fonts/'), value: 'public, max-age=2592000' },
	{ match: (p) => p.startsWith('/imgs/'), value: 'public, max-age=86400' },
	{ match: (p) => p === '/favicon.svg' || p === '/favicon.ico', value: 'public, max-age=86400' },
	{ match: (p) => p === '/robots.txt', value: 'public, max-age=3600' }
];

const staticCache: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
		return response;
	}
	if (response.status >= 400) return response;
	const path = event.url.pathname;
	for (const rule of STATIC_CACHE_RULES) {
		if (rule.match(path)) {
			response.headers.set('cache-control', rule.value);
			break;
		}
	}
	return response;
};

// A skin is compiled in at build time and read again from SKIN_DIR here. The
// build already refused a bad one, so this fails only when the container was
// started against a different skin than its code was built with, or one this
// code cannot read. Thrown at module load, like the gate config below, so the
// process exits instead of serving pages from a skin nobody validated.
try {
	assertSkinAtBoot(builtSkin);
} catch (e) {
	log.error('boot.skin-refused', { error: e as Error });
	throw e;
}

// Same footing: a mail transport missing its sending domain would come up and
// then fail every sign-in, so the process exits naming the variable instead.
try {
	assertMailConfig();
} catch (e) {
	log.error('boot.mail-refused', { error: e as Error });
	throw e;
}

// A skin that turns GitHub linking on without the OAuth client would render a
// Connect button that fails for every member.
try {
	assertGithubLinkConfig(GITHUB_LINK_ENABLED, env);
} catch (e) {
	log.error('boot.github-link-refused', { error: e as Error });
	throw e;
}

// A skin that turns repo access on without the GitHub App would come up and
// fail its first sync an hour later, with nobody watching the log.
try {
	assertRepoAccessConfig(repo_access, env);
} catch (e) {
	log.error('boot.repo-access-refused', { error: e as Error });
	throw e;
}

// The backstop half of the migration contract: `pnpm migrate` runs as a deploy
// step before the container starts, so this finds the schema current and does
// nothing. It stays because `restart: unless-stopped` restarts this container
// on a host reboot, on the memory limit, and on every `docker compose up -d` —
// deleting it would turn one skipped deploy step into a silently stale schema.
// It does not gate: ensureSchema logs and swallows. See docs/deployment.md.
void ensureSchema();

// Retention for the audit trail, on the same "the app does it at boot, no
// scheduler" footing as the schema step above. The first prune fires minutes
// after boot, by which time ensureSchema has created the table. See docs/features.md,
// Audit trail.
startAuditPruner();

// Hourly, on the same in-process footing; off unless the skin sets repo_access.
startRepoAccessSync(env);

// Parsed at module load, so a deployment that meant to be gated and mistyped
// SITE_GATE fails to start instead of coming up open. Host-only, like the
// session cookie.
const siteGate = createSiteGate(parseGateConfig(env), { secure: !dev });

// securityHeaders runs outermost so its response phase runs last and its values
// are the ones on the wire. It is the only unconditional handler here: a
// redirect *thrown* by `authorization` below unwinds past it and reaches the
// client bare, which is why the headers are proven on responses rather than
// assumed (src/lib/server/security-headers.test.ts).
// expireRetiredCookies wraps originCheck and siteGate so a refused or gated
// visitor still loses the retired and apex cookies on that same response; it
// reads only the request's own cookie header and resolves no session.
// originCheck follows, ahead of every hook that reads a session or a store, so
// a refused request costs nothing and its 403 still carries the header baseline.
// Both skip the bearer API routes (browserOnly), which carry no browser
// credential for either to protect.
// siteGate sits before everything else that remains: it
// returns its responses rather than throwing, so they still collect the header
// baseline on the way out, and short-circuiting above sessionLoader means a
// gated request costs no Redis or Postgres round-trip.
export const handle: Handle = sequence(
	securityHeaders,
	expireRetiredCookies,
	browserOnly(originCheck),
	browserOnly(siteGate),
	staticCache,
	noStoreGated,
	sessionLoader,
	authorization
);
