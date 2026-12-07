// A fake of the GitHub REST endpoints repo access calls, answered at the fetch
// layer so the real client in github-app.ts (and @octokit/app's JWT signing
// and token minting) runs against it. Tests only; nothing here reaches the
// network.

import crypto from 'node:crypto';
import pg from 'pg';

// The database tests that use this fake share AUDIT_TEST_DATABASE_URL and its
// fixtures (group slugs, member emails, every repo_grant row), and the test
// runner runs files in parallel processes: two of them at once insert the same
// member and delete each other's grants. Each importing process holds this
// session lock until it exits, so those files run one at a time. The socket is
// unref'd so holding the lock never keeps a finished process alive.
const SHARED_FIXTURE_LOCK = 4_607_004;
if (process.env.AUDIT_TEST_DATABASE_URL) {
	const holder = new pg.Client({ connectionString: process.env.AUDIT_TEST_DATABASE_URL });
	holder.on('error', () => {});
	await holder.connect();
	await holder.query('SELECT pg_advisory_lock($1)', [SHARED_FIXTURE_LOCK]);
	(holder as unknown as { connection: { stream: { unref(): void } } }).connection.stream.unref();
}

export type FakeUser = { id: number; login: string };
export type FakeInvitation = {
	id: number;
	invitee: FakeUser;
	expired: boolean;
	permission: string;
	// Who sent it. Invitations the PUT creates name the app's bot; one a test
	// pushes by hand with none stands for an invitation an admin sent.
	inviter?: FakeUser;
};
export type FakeCall = { method: string; path: string; body: unknown };

export const FAKE_INSTALLATION = 77;
export const FAKE_APP_SLUG = 'skin-access';
export const FAKE_APP_BOT: FakeUser = { id: 4_242_000, login: `${FAKE_APP_SLUG}[bot]` };
const TOKEN = 'ghs_fake_installation_token';

export function testAppKey(): { privateKey: string; publicKey: crypto.KeyObject; b64: string } {
	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	return { privateKey: pem, publicKey, b64: Buffer.from(pem).toString('base64') };
}

function verifyJwt(token: string, key: crypto.KeyObject, appId: string): boolean {
	const [h, p, s] = token.split('.');
	if (!h || !p || !s) return false;
	const header = JSON.parse(Buffer.from(h, 'base64url').toString());
	const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
	const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
	return ok && header.alg === 'RS256' && String(payload.iss) === appId;
}

export class FakeGithub {
	collaborators = new Map<number, FakeUser & { role: string }>();
	invitations: FakeInvitation[] = [];
	orgMembers = new Map<number, FakeUser>();
	users = new Map<number, string>();
	// Account creation times by id, as GET /user/{id} reports them.
	created = new Map<number, string>();
	organization = true;
	calls: FakeCall[] = [];
	// A read that answers 500, by name: installation, app, collaborators, invitations, org, user.
	failRead: string | null = null;
	// Invites GitHub accepts before it answers the next with a limit.
	invitesLeft = Infinity;
	limitAs: 'rate' | 'invitations' = 'rate';
	// Resolved before each read is answered, so a test can hold a run mid-flight.
	gate: Promise<void> | null = null;
	// The next PUT lands on GitHub and its answer is lost on the way back.
	loseNextPutAnswer = false;
	private nextInvitation = 900;

	constructor(
		readonly owner: string,
		readonly repo: string,
		private readonly key: crypto.KeyObject,
		private readonly appId: string
	) {}

	user(id: number, login: string): FakeUser {
		this.users.set(id, login);
		return { id, login };
	}

	invited(id: number): FakeInvitation | undefined {
		return this.invitations.find((i) => i.invitee.id === id);
	}

	accept(id: number): void {
		const inv = this.invited(id);
		if (!inv) throw new Error(`no invitation for ${id}`);
		this.invitations = this.invitations.filter((i) => i !== inv);
		const role = inv.permission === 'pull' ? 'read' : inv.permission;
		this.collaborators.set(id, { ...inv.invitee, role });
	}

	// Calls that change the repo; minting an installation token changes nothing.
	writes(): FakeCall[] {
		return this.calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/access_tokens'));
	}

	fetch: typeof fetch = async (input, init) => {
		const url = new URL(typeof input === 'string' ? input : (input as Request).url);
		const method = (init?.method ?? 'GET').toUpperCase();
		const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null;
		const auth = new Headers(init?.headers).get('authorization') ?? '';
		this.calls.push({ method, path: url.pathname, body });
		if (method === 'GET' && this.gate) await this.gate;
		const res = this.answer(method, url, body, auth);
		if (method === 'PUT' && this.loseNextPutAnswer) {
			this.loseNextPutAnswer = false;
			throw new TypeError('fetch failed');
		}
		return res;
	};

	private answer(method: string, url: URL, body: unknown, auth: string): Response {
		const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
			new Response(status === 204 ? null : JSON.stringify(data), {
				status,
				headers: { 'content-type': 'application/json', ...headers }
			});
		const repoPath = `/repos/${this.owner}/${this.repo}`;
		const path = url.pathname;
		const page = Number(url.searchParams.get('page') ?? '1');
		const perPage = Number(url.searchParams.get('per_page') ?? '30');
		const paged = <T>(rows: T[]) => rows.slice((page - 1) * perPage, page * perPage);
		const broken = (name: string) =>
			this.failRead === name ? json(500, { message: 'Server Error' }) : null;

		if (path === `${repoPath}/installation` && method === 'GET') {
			if (!auth.startsWith('bearer ') || !verifyJwt(auth.slice(7), this.key, this.appId)) {
				return json(401, { message: 'A JSON web token could not be decoded' });
			}
			return (
				broken('installation') ??
				json(200, {
					id: FAKE_INSTALLATION,
					account: { login: this.owner, type: this.organization ? 'Organization' : 'User' }
				})
			);
		}
		if (path === '/app' && method === 'GET') {
			if (!auth.startsWith('bearer ') || !verifyJwt(auth.slice(7), this.key, this.appId)) {
				return json(401, { message: 'A JSON web token could not be decoded' });
			}
			return broken('app') ?? json(200, { id: Number(this.appId), slug: FAKE_APP_SLUG });
		}
		if (path === `/app/installations/${FAKE_INSTALLATION}/access_tokens` && method === 'POST') {
			if (!auth.startsWith('bearer ') || !verifyJwt(auth.slice(7), this.key, this.appId)) {
				return json(401, { message: 'A JSON web token could not be decoded' });
			}
			return json(201, {
				token: TOKEN,
				expires_at: new Date(Date.now() + 3600_000).toISOString(),
				permissions: { administration: 'write', members: 'read' },
				repository_selection: 'selected'
			});
		}
		if (auth !== `token ${TOKEN}`) return json(401, { message: 'Bad credentials' });

		if (path === `${repoPath}/collaborators` && method === 'GET') {
			if (url.searchParams.get('affiliation') !== 'all') return json(400, { message: 'want all' });
			return (
				broken('collaborators') ??
				json(200, paged([...this.collaborators.values()].map((c) => ({ ...c, role_name: c.role }))))
			);
		}
		if (path === `${repoPath}/invitations` && method === 'GET') {
			return broken('invitations') ?? json(200, paged(this.invitations));
		}
		if (path === `/orgs/${this.owner}/members` && method === 'GET') {
			if (!this.organization) return json(404, { message: 'Not Found' });
			return broken('org') ?? json(200, paged([...this.orgMembers.values()]));
		}
		const userMatch = /^\/user\/(\d+)$/.exec(path);
		if (userMatch && method === 'GET') {
			const id = Number(userMatch[1]);
			const login = this.users.get(id);
			return (
				broken('user') ??
				(login
					? json(200, { id, login, created_at: this.created.get(id) ?? '2015-01-01T00:00:00Z' })
					: json(404, { message: 'Not Found' }))
			);
		}
		const byLogin = /^\/users\/([^/]+)$/.exec(path);
		if (byLogin && method === 'GET') {
			const login = decodeURIComponent(byLogin[1]);
			const hit = [...this.users].find(([, l]) => l.toLowerCase() === login.toLowerCase());
			return hit ? json(200, { id: hit[0], login: hit[1] }) : json(404, { message: 'Not Found' });
		}
		const perm = new RegExp(`^${repoPath}/collaborators/([^/]+)/permission$`).exec(path);
		if (perm && method === 'GET') {
			const login = decodeURIComponent(perm[1]);
			const id = [...this.users].find(([, l]) => l.toLowerCase() === login.toLowerCase())?.[0];
			if (id === undefined) return json(404, { message: 'Not Found' });
			const c = this.collaborators.get(id);
			const legacy: Record<string, string> = { maintain: 'write', triage: 'read' };
			const permission = c ? (legacy[c.role] ?? c.role) : this.orgMembers.has(id) ? 'read' : 'none';
			return json(200, { permission, role_name: c?.role ?? permission, user: { id, login } });
		}
		const collab = new RegExp(`^${repoPath}/collaborators/([^/]+)$`).exec(path);
		if (collab && method === 'PUT') {
			const login = decodeURIComponent(collab[1]);
			const id = [...this.users].find(([, l]) => l.toLowerCase() === login.toLowerCase())?.[0];
			if (id === undefined) return json(404, { message: 'Not Found' });
			// A personal repository ignores the requested permission: every
			// collaborator there has write.
			const requested = (body as { permission?: string } | null)?.permission ?? 'push';
			const permission = this.organization ? requested : 'push';
			const existing = this.collaborators.get(id);
			if (existing || this.orgMembers.has(id)) {
				// What GitHub does, and what the sync must never cause.
				const role = permission === 'pull' ? 'read' : permission;
				this.collaborators.set(id, { id, login, role });
				return json(204, null);
			}
			if (this.invitesLeft <= 0) {
				return this.limitAs === 'rate'
					? json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
					: json(422, { message: 'Invitation limit reached for this repository' });
			}
			this.invitesLeft -= 1;
			const inv = {
				id: this.nextInvitation++,
				invitee: { id, login },
				inviter: FAKE_APP_BOT,
				expired: false,
				permission
			};
			this.invitations.push(inv);
			return json(201, inv);
		}
		if (collab && method === 'DELETE') {
			const login = decodeURIComponent(collab[1]);
			const hit = [...this.collaborators.values()].find((c) => c.login === login);
			if (hit) this.collaborators.delete(hit.id);
			return json(204, null);
		}
		const inv = new RegExp(`^${repoPath}/invitations/(\\d+)$`).exec(path);
		if (inv && method === 'DELETE') {
			this.invitations = this.invitations.filter((i) => i.id !== Number(inv[1]));
			return json(204, null);
		}
		return json(404, { message: `fake GitHub has no ${method} ${path}` });
	}
}
