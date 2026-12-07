// The GitHub App repo access authenticates as, and the handful of REST calls
// the sync makes with it. @octokit/app signs the app JWT and mints the
// installation token; nothing here builds a JWT by hand.
//
// The private key reaches GitHub's signer and nowhere else. Every failure
// leaves this module as a RepoCallError built from the route and the status,
// never from the library's error, whose cause chain and request options are
// not ours to vouch for. The library's own logger is silenced for the same
// reason.
//
// No $env or $app import, so a script or a test can build a client from its
// own environment record.

import { App } from '@octokit/app';
import { Octokit } from '@octokit/core';

export const GITHUB_APP_ID = 'GITHUB_APP_ID';
export const GITHUB_APP_KEY = 'GITHUB_APP_PRIVATE_KEY_B64';

export type GithubAppConfig = { appId: string; privateKey: string };

const PEM = /^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----\s*$/;

// Base64 because the compose stack passes the env file and mounts no secret
// file, and a PEM's line breaks do not survive an env file. A value that does
// not decode to a PEM is refused at boot, not on the first sync an hour later.
export function githubAppConfig(e: Record<string, string | undefined>): GithubAppConfig {
	const appId = e[GITHUB_APP_ID]?.trim() ?? '';
	const encoded = e[GITHUB_APP_KEY]?.trim() ?? '';
	const missing = [...(appId ? [] : [GITHUB_APP_ID]), ...(encoded ? [] : [GITHUB_APP_KEY])];
	if (missing.length) {
		throw new Error(
			`The skin sets repo_access, which needs ${missing.join(' and ')}: the GitHub App the sync invites collaborators as. ` +
				`Set ${missing.length > 1 ? 'both' : 'it'}, or remove repo_access from skin.yaml.`
		);
	}
	if (!/^[1-9]\d*$/.test(appId)) {
		throw new Error(`${GITHUB_APP_ID} must be the GitHub App's numeric id.`);
	}
	const privateKey = Buffer.from(encoded, 'base64').toString('utf8');
	if (!PEM.test(privateKey)) {
		throw new Error(
			`${GITHUB_APP_KEY} does not decode to a PEM private key. Set it to the output of \`base64 < app.private-key.pem | tr -d '\\n'\`.`
		);
	}
	return { appId, privateKey };
}

// The two boot refusals beside the skin's own: repo_access without
// github_link is refused by the schema, so the build fails before this runs.
export function assertRepoAccessConfig(
	repoAccess: unknown,
	e: Record<string, string | undefined>
): void {
	if (repoAccess !== undefined) githubAppConfig(e);
}

export type RepoUser = { id: string; login: string };
export type Collaborator = RepoUser & { role: string };
// `inviter` is the login of whoever sent it; an invitation this app sent
// names the app's bot account (see RepoClient.appBot).
export type Invitation = RepoUser & {
	invitationId: number;
	expired: boolean;
	inviter: string | null;
};

// What a failed call tells the sync: which call, the status (null when GitHub
// never answered), and whether GitHub said to slow down. GitHub caps how many
// invitations a repo may send a day and answers the next one with a 422
// naming the limit; the sync treats that as it treats a rate limit.
export class RepoCallError extends Error {
	constructor(
		readonly call: string,
		readonly status: number | null,
		readonly limited: boolean
	) {
		super(
			`GitHub ${call} ${status === null ? 'got no answer' : `answered ${status}`}${limited ? ' (rate or invitation limit)' : ''}`
		);
		this.name = 'RepoCallError';
	}
}

export type InviteAnswer =
	{ kind: 'invited'; invitationId: number | null; invitee: RepoUser | null } | { kind: 'existing' };

export interface RepoClient {
	// The repo's owner, and whether it is an organization (only then has it members).
	owner(): Promise<{ login: string; organization: boolean }>;
	collaborators(): Promise<Collaborator[]>;
	invitations(): Promise<Invitation[]>;
	// The login GitHub shows as the inviter on invitations this app sends.
	appBot(): Promise<string>;
	orgMembers(org: string): Promise<RepoUser[]>;
	// The account's current login, or null when the id no longer exists.
	user(id: string): Promise<RepoUser | null>;
	// The same read with the account's creation time, which an admin weighs
	// when deciding a request: null when GitHub gave none.
	profile(id: string): Promise<(RepoUser & { createdAt: string | null }) | null>;
	// The account a login names now, or null when GitHub knows no such login.
	byLogin(login: string): Promise<RepoUser | null>;
	// What the account behind `login` holds on the repo right now, read just
	// before an invite: null when GitHub reports no such collaborator.
	access(login: string): Promise<{ id: string | null; permission: string } | null>;
	// 'existing' when GitHub reports the login already a collaborator, which
	// means it just set that collaborator's permission: the sync's checks exist
	// so this is never reached. Otherwise the invitation GitHub created, with
	// the account it went to, which the sync compares with the id it meant.
	invite(login: string, permission: string): Promise<InviteAnswer>;
	removeCollaborator(login: string): Promise<void>;
	cancelInvitation(invitationId: number): Promise<void>;
}

export const GITHUB_TIMEOUT_MS = 10_000;
const PAGE = 100;
// A ceiling, not an expectation: past it a list is refused as unread rather
// than read in part, since a partial list reads as people missing.
const MAX_PAGES = 50;

type Fetch = typeof fetch;

function timed(base: Fetch, ms: number): Fetch {
	return (input, init) => {
		const timeout = AbortSignal.timeout(ms);
		const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
		return base(input, { ...init, signal, redirect: 'error' });
	};
}

function limitedBy(e: {
	status?: number;
	message?: string;
	response?: { headers?: Record<string, unknown> };
}): boolean {
	const status = e.status ?? 0;
	const remaining = e.response?.headers?.['x-ratelimit-remaining'];
	const message = String(e.message ?? '');
	if (status === 429) return true;
	if (status === 403) return remaining === '0' || /rate limit/i.test(message);
	if (status === 422) return /limit/i.test(message);
	return false;
}

// Octokit reports a timeout or a dropped connection as status 500 with no
// response, which would read as GitHub refusing the call; only a response
// proves GitHub answered.
function callError(call: string, e: unknown): RepoCallError {
	const err = (e ?? {}) as { status?: unknown; response?: unknown };
	const status =
		err.response && typeof err.status === 'number' && err.status >= 100 ? err.status : null;
	return new RepoCallError(call, status, status !== null && limitedBy(e as never));
}

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

export function createRepoClient(
	cfg: GithubAppConfig,
	repo: string,
	opts: { fetch?: Fetch; timeoutMs?: number; userAgent?: string } = {}
): RepoClient {
	const [owner, name] = repo.split('/');
	const fetchImpl = timed(opts.fetch ?? fetch, opts.timeoutMs ?? GITHUB_TIMEOUT_MS);
	const Client = Octokit.defaults({
		request: { fetch: fetchImpl },
		userAgent: opts.userAgent ?? 'repo-access',
		log: SILENT
	});
	const app = new App({
		appId: cfg.appId,
		privateKey: cfg.privateKey,
		Octokit: Client,
		log: SILENT
	});

	let installation: Promise<{ octokit: Octokit; owner: string; organization: boolean }> | null =
		null;
	const connect = () =>
		(installation ??= (async () => {
			const { data } = await app.octokit.request('GET /repos/{owner}/{repo}/installation', {
				owner,
				repo: name
			});
			const account = (data.account ?? {}) as { login?: string; type?: string };
			return {
				octokit: (await app.getInstallationOctokit(data.id)) as Octokit,
				owner: account.login ?? owner,
				organization: account.type === 'Organization'
			};
		})().catch((e) => {
			installation = null;
			throw e;
		}));

	async function call<T>(label: string, fn: (o: Octokit) => Promise<T>): Promise<T> {
		try {
			return await fn((await connect()).octokit);
		} catch (e) {
			throw callError(label, e);
		}
	}

	async function pages<T>(label: string, route: string, params: Record<string, unknown>) {
		return call(label, async (o) => {
			const out: T[] = [];
			for (let page = 1; page <= MAX_PAGES; page++) {
				const { data } = await o.request(route, { ...params, per_page: PAGE, page });
				const rows = data as T[];
				out.push(...rows);
				if (rows.length < PAGE) return out;
			}
			throw new Error(`more than ${MAX_PAGES * PAGE} entries`);
		});
	}

	const asUser = (u: { id?: unknown; login?: unknown } | null | undefined): RepoUser | null =>
		u && Number.isSafeInteger(u.id) && typeof u.login === 'string'
			? { id: String(u.id), login: u.login }
			: null;

	return {
		async owner() {
			try {
				const c = await connect();
				return { login: c.owner, organization: c.organization };
			} catch (e) {
				throw callError('installation', e);
			}
		},
		async collaborators() {
			const rows = await pages<{ id: number; login: string; role_name?: string }>(
				'collaborators',
				'GET /repos/{owner}/{repo}/collaborators',
				{ owner, repo: name, affiliation: 'all' }
			);
			return rows.flatMap((r) => {
				const u = asUser(r);
				return u ? [{ ...u, role: r.role_name ?? '' }] : [];
			});
		},
		async invitations() {
			const rows = await pages<{
				id: number;
				expired?: boolean;
				invitee?: { id: number; login: string } | null;
				inviter?: { login?: unknown } | null;
			}>('invitations', 'GET /repos/{owner}/{repo}/invitations', { owner, repo: name });
			return rows.flatMap((r) => {
				const u = asUser(r.invitee);
				const inviter = typeof r.inviter?.login === 'string' ? r.inviter.login : null;
				return u ? [{ ...u, invitationId: r.id, expired: r.expired === true, inviter }] : [];
			});
		},
		async appBot() {
			try {
				const { data } = await app.octokit.request('GET /app');
				const slug = (data as { slug?: unknown } | null)?.slug;
				if (typeof slug !== 'string' || !slug) throw new Error('GET /app named no slug');
				return `${slug}[bot]`;
			} catch (e) {
				throw callError('app', e);
			}
		},
		async orgMembers(org) {
			const rows = await pages<{ id: number; login: string }>(
				'org members',
				'GET /orgs/{org}/members',
				{ org, filter: 'all' }
			);
			return rows.flatMap((r) => asUser(r) ?? []);
		},
		async user(id) {
			try {
				return await call('user', async (o) => {
					const { data } = await o.request('GET /user/{account_id}', { account_id: Number(id) });
					return asUser(data as { id: number; login: string });
				});
			} catch (e) {
				if (e instanceof RepoCallError && e.status === 404) return null;
				throw e;
			}
		},
		async profile(id) {
			try {
				return await call('user', async (o) => {
					const { data } = await o.request('GET /user/{account_id}', { account_id: Number(id) });
					const u = asUser(data as { id: number; login: string });
					if (!u) return null;
					const created = (data as { created_at?: unknown }).created_at;
					const at = typeof created === 'string' ? new Date(created) : null;
					return {
						...u,
						createdAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null
					};
				});
			} catch (e) {
				if (e instanceof RepoCallError && e.status === 404) return null;
				throw e;
			}
		},
		async byLogin(login) {
			try {
				return await call('user by login', async (o) => {
					const { data } = await o.request('GET /users/{username}', { username: login });
					return asUser(data as { id: number; login: string });
				});
			} catch (e) {
				if (e instanceof RepoCallError && e.status === 404) return null;
				throw e;
			}
		},
		async access(login) {
			try {
				return await call('permission', async (o) => {
					const { data } = await o.request(
						'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
						{ owner, repo: name, username: login }
					);
					const d = data as { permission?: string; user?: { id?: unknown; login?: unknown } };
					return { id: asUser(d.user)?.id ?? null, permission: d.permission ?? '' };
				});
			} catch (e) {
				if (e instanceof RepoCallError && e.status === 404) return null;
				throw e;
			}
		},
		async invite(login, permission): Promise<InviteAnswer> {
			return call('invite', async (o) => {
				const res = await o.request('PUT /repos/{owner}/{repo}/collaborators/{username}', {
					owner,
					repo: name,
					username: login,
					permission
				});
				if (res.status !== 201) return { kind: 'existing' };
				const d = (res.data ?? {}) as { id?: unknown; invitee?: { id?: unknown; login?: unknown } };
				return {
					kind: 'invited',
					invitationId: Number.isSafeInteger(d.id) ? (d.id as number) : null,
					invitee: asUser(d.invitee)
				};
			});
		},
		async removeCollaborator(login) {
			await call('remove collaborator', (o) =>
				o.request('DELETE /repos/{owner}/{repo}/collaborators/{username}', {
					owner,
					repo: name,
					username: login
				})
			);
		},
		async cancelInvitation(invitationId) {
			await call('cancel invitation', (o) =>
				o.request('DELETE /repos/{owner}/{repo}/invitations/{invitation_id}', {
					owner,
					repo: name,
					invitation_id: invitationId
				})
			);
		}
	};
}
