// A member proves a GitHub account is theirs through GitHub's web OAuth flow,
// and the member row keeps the account's numeric id and current login. The
// flow asks for no scope and the access token is used once, to read
// `GET /user`, then dropped: nothing here can act on GitHub as the member.
//
// Off unless the skin carries `github_link`. The routes are
// /members/[id]/github/connect and /members/[id]/github/callback. This module
// holds the switch and the flow's pure parts, so hooks and pages read them
// without loading github-link-store.ts and its Postgres, Redis and GitHub calls.

//
// No $env or $app import, so the pages that read the switch stay loadable
// outside Vite. Callers pass the env record and `dev`: under `vite dev`, .env
// reaches $env/dynamic/private and not process.env.

import crypto from 'node:crypto';
import { github_link } from '$skin/skin.yaml';

export const GITHUB_LINK_ENABLED = github_link !== undefined;

// The callback answers every visitor with its own result: a refusal sentence
// or the stored link. Hooks and layouts that would otherwise redirect (login,
// access request, first-visit onboarding) step aside on this one route.
export const GITHUB_CALLBACK_ROUTE = '/group/[slug]/members/[id]/github/callback';
export function isGithubCallback(routeId: string | null | undefined): boolean {
	return GITHUB_LINK_ENABLED && routeId === GITHUB_CALLBACK_ROUTE;
}

export type GithubOAuthClient = { clientId: string; clientSecret: string };

// Thrown rather than read lazily on the first connect: a site that turned the
// feature on and forgot the client would otherwise render a Connect button
// that fails for every member, with nothing in the log until someone clicks.
export function githubOAuthClient(
	e: Record<string, string | undefined> = process.env
): GithubOAuthClient {
	const clientId = e.GITHUB_OAUTH_CLIENT_ID?.trim() ?? '';
	const clientSecret = e.GITHUB_OAUTH_CLIENT_SECRET?.trim() ?? '';
	const missing = [
		...(clientId ? [] : ['GITHUB_OAUTH_CLIENT_ID']),
		...(clientSecret ? [] : ['GITHUB_OAUTH_CLIENT_SECRET'])
	];
	if (missing.length) {
		throw new Error(
			`The skin sets github_link, which needs ${missing.join(' and ')}: the GitHub OAuth client members connect their accounts through. ` +
				`Set ${missing.length > 1 ? 'both' : 'it'}, or remove github_link from skin.yaml.`
		);
	}
	return { clientId, clientSecret };
}

export function assertGithubLinkConfig(
	enabled: boolean = GITHUB_LINK_ENABLED,
	e: Record<string, string | undefined> = process.env
): void {
	if (enabled) githubOAuthClient(e);
}

// The flow's state and PKCE verifier live in the browser between the two
// requests, in a cookie named by the session cookie's rule: `__Host-`
// outside dev, so no other host under the apex can plant one, and bare in dev,
// whose plain http cannot carry a Secure cookie. Lax, because the callback
// arrives as a top-level navigation from github.com.
export const FLOW_TTL_SECONDS = 10 * 60;
export function flowCookie(isDev: boolean) {
	return {
		name: (isDev ? 'github_link_flow' : '__Host-github_link_flow') as string,
		options: {
			path: '/',
			httpOnly: true,
			secure: !isDev,
			sameSite: 'lax',
			maxAge: FLOW_TTL_SECONDS
		}
	} as const;
}

export type FlowState = {
	state: string;
	verifier: string;
	memberId: string;
	subject: string;
	returnTo: string;
};

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';

const base64url = (b: Buffer) => b.toString('base64url');

export function startFlow(input: {
	client: GithubOAuthClient;
	memberId: string;
	subject: string;
	returnTo: string;
	redirectUri: string;
}): { cookie: string; authorizeUrl: string } {
	const flow: FlowState = {
		state: base64url(crypto.randomBytes(32)),
		verifier: base64url(crypto.randomBytes(32)),
		memberId: input.memberId,
		subject: input.subject,
		returnTo: input.returnTo
	};
	const challenge = base64url(crypto.createHash('sha256').update(flow.verifier).digest());
	const url = new URL(AUTHORIZE_URL);
	url.search = new URLSearchParams({
		client_id: input.client.clientId,
		redirect_uri: input.redirectUri,
		state: flow.state,
		code_challenge: challenge,
		code_challenge_method: 'S256'
	}).toString();
	return { cookie: base64url(Buffer.from(JSON.stringify(flow))), authorizeUrl: url.href };
}

export function parseFlow(raw: string | undefined): FlowState | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
		const keys: (keyof FlowState)[] = ['state', 'verifier', 'memberId', 'subject', 'returnTo'];
		return v && keys.every((k) => typeof v[k] === 'string' && v[k]) ? (v as FlowState) : null;
	} catch {
		return null;
	}
}

export function stateMatches(flow: FlowState | null, state: string | null): boolean {
	if (!flow || !state) return false;
	const a = Buffer.from(flow.state);
	const b = Buffer.from(state);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type Refusal =
	'state' | 'not-yours' | 'denied' | 'reused' | 'github' | 'taken' | 'rate-limited' | 'blocked';

export const REFUSALS: Record<Refusal, string> = {
	state:
		'This GitHub connection could not be matched to one you started here, or it expired. Nothing was changed; start again from your profile.',
	'not-yours': 'You can only connect a GitHub account to your own profile. Nothing was changed.',
	denied: 'GitHub did not authorize the connection, so nothing was changed.',
	reused:
		'This GitHub authorization was already used or has expired. Nothing was changed; start again from your profile.',
	github:
		'GitHub could not be reached or did not answer as expected. Nothing was changed; try again in a few minutes.',
	taken:
		'That GitHub account is already connected to another member of this community. Nothing was changed.',
	'rate-limited': 'Too many GitHub connection attempts from this profile. Try again in an hour.',
	// Never names the block or its reason: the member or account it stops
	// learns only that a person can help.
	blocked: "This GitHub account can't be linked here. Contact the site's admins."
};

// A `github` profile link whose handle is the linked login, compared without
// case as GitHub compares logins. Every other link is returned as it came.
export function markVerified<T extends { site: string; handle: string }>(
	links: readonly T[],
	login: string | null
): (T & { verified?: true })[] {
	const want = login?.toLowerCase();
	return links.map((l) =>
		want && l.site === 'github' && l.handle.toLowerCase() === want ? { ...l, verified: true } : l
	);
}
