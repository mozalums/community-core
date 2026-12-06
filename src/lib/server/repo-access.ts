// Members of one group with a linked GitHub account become collaborators on
// one repo, and stop being collaborators when they stop being members. Off
// unless the skin carries `repo_access`.
//
// The one rule everything here serves: this never lowers or removes access it
// did not grant. GitHub's add-collaborator call also sets the permission of
// someone already on the repo, so it is made only for an id in none of the
// repo's actual sets (collaborators of every affiliation, pending invitations,
// members of the owning org), and only after every one of those reads
// succeeded. A revoke needs a repo_grant row, which only an invite made here
// writes, and is skipped for a collaborator whose role is above what this
// feature can grant or who belongs to the owning org: someone else has given
// that person access since.
//
// No $env import, so the modules that trigger a sync stay loadable outside
// Vite. hooks.server.ts hands the env record to startRepoAccessSync: under
// `vite dev`, .env reaches $env/dynamic/private and not process.env.

import { repo_access, site } from '$skin/skin.yaml';
import { auditIn, schedulePrune, type AuditEntry } from '$lib/server/audit-core';
import {
	RepoCallError,
	createRepoClient,
	githubAppConfig,
	type RepoClient,
	type RepoUser
} from '$lib/server/github-app';
import { log } from '$lib/server/log';
import { refreshGithubLoginsIn, type Client } from '$lib/server/member-write-core';

// Loaded on first use: the writes that trigger a sync import this module, and
// with the feature off nothing here ever needs a pool.
const pg = () => import('$lib/server/postgres');

export type RepoPermission = 'pull' | 'triage';
export type RepoAccessConfig = { repo: string; group: string; permission: RepoPermission };

export function repoAccessConfig(
	block: typeof repo_access = repo_access,
	defaultGroup: string = site.default_group
): RepoAccessConfig | null {
	if (!block) return null;
	return {
		repo: block.repo,
		group: block.group ?? defaultGroup,
		permission: block.permission ?? 'pull'
	};
}

export const REPO_ACCESS = repoAccessConfig();

// The roles GitHub reports for the two permissions a grant can carry. A
// collaborator holding any other role was raised by someone else.
const GRANTABLE_ROLES = new Set(['read', 'pull', 'triage']);

export type GrantState = 'invited' | 'granted';
export type Grant = { id: string; login: string; state: GrantState };
export type Linked = { memberId: string; id: string; login: string | null };

export type SyncResult = {
	outcome: 'ok' | 'limited' | 'failed' | 'busy';
	invited: string[];
	accepted: string[];
	revoked: string[];
	detail: string | null;
};

// Each write is its own transaction with its audit row; a GitHub call never
// sits inside one, since no rollback can take back an invitation.
export interface RepoAccessTx {
	group(slug: string): Promise<{ id: string; slug: string } | null>;
	linked(groupId: string): Promise<Linked[]>;
	grants(): Promise<Grant[]>;
	refreshLogins(users: readonly RepoUser[]): Promise<void>;
	reserve(id: string, login: string): Promise<void>;
	confirmInvite(id: string, login: string, audit: AuditEntry): Promise<void>;
	markGranted(id: string, login: string, audit: AuditEntry): Promise<void>;
	drop(id: string, audit: AuditEntry | null): Promise<void>;
	finish(
		outcome: SyncResult['outcome'],
		detail: string | null,
		audit: AuditEntry | null
	): Promise<void>;
}

export interface RepoAccessStore {
	// Runs `fn` holding the sync lock, or answers 'busy' when another run holds it.
	locked<T>(fn: (tx: RepoAccessTx) => Promise<T>): Promise<T | 'busy'>;
}

export type Actor = { actorSubject: string | null; actorEmail: string | null };
const SYSTEM: Actor = { actorSubject: 'system:repo-access', actorEmail: null };

async function run(
	cfg: RepoAccessConfig,
	gh: RepoClient,
	tx: RepoAccessTx,
	actor: Actor
): Promise<SyncResult> {
	const result: SyncResult = {
		outcome: 'ok',
		invited: [],
		accepted: [],
		revoked: [],
		detail: null
	};
	const group = await tx.group(cfg.group);
	const entry = (action: string, meta: Record<string, unknown>): AuditEntry => ({
		...actor,
		category: 'authz',
		action,
		groupId: group?.id ?? null,
		groupSlug: group?.slug ?? cfg.group,
		meta: { repo: cfg.repo, ...meta }
	});
	const fail = async (detail: string, limited = false) => {
		result.outcome = limited ? 'limited' : 'failed';
		result.detail = detail;
		if (limited) log.warn('repo-access.limited', { repo: cfg.repo, detail });
		else log.error('repo-access.sync-failed', { repo: cfg.repo, detail });
		await tx.finish(
			result.outcome,
			detail,
			limited ? null : entry('repo-access.sync-failed', { detail })
		);
		return result;
	};
	if (!group) return fail(`no active group "${cfg.group}"`);

	let collaborators, invitations, orgMembers: RepoUser[];
	try {
		const owner = await gh.owner();
		[collaborators, invitations, orgMembers] = await Promise.all([
			gh.collaborators(),
			gh.invitations(),
			owner.organization ? gh.orgMembers(owner.login) : Promise.resolve([])
		]);
	} catch (e) {
		const limited = e instanceof RepoCallError && e.limited;
		return fail(
			`reading the repo's access failed, so nothing was revoked: ${describe(e)}`,
			limited
		);
	}

	const collab = new Map(collaborators.map((c) => [c.id, c]));
	const pending = new Map(invitations.filter((i) => !i.expired).map((i) => [i.id, i]));
	const expired = new Map(invitations.filter((i) => i.expired).map((i) => [i.id, i]));
	const org = new Map(orgMembers.map((m) => [m.id, m]));
	const linked = await tx.linked(group.id);
	const desired = new Map(linked.map((l) => [l.id, l]));
	const grants = await tx.grants();

	await tx.refreshLogins(
		[...collaborators, ...invitations, ...orgMembers].filter((u) => desired.has(u.id))
	);

	const stopped = (e: unknown) => {
		if (e instanceof RepoCallError && e.limited) {
			result.outcome = 'limited';
			result.detail = describe(e);
			log.warn('repo-access.limited', { repo: cfg.repo, detail: result.detail });
			return true;
		}
		return false;
	};
	const failures: string[] = [];

	for (const g of grants) {
		const c = collab.get(g.id);
		if (g.state === 'invited' && c && desired.has(g.id)) {
			await tx.markGranted(
				g.id,
				c.login,
				entry('repo-access.accepted', { githubUserId: g.id, login: c.login })
			);
			result.accepted.push(c.login);
		}
	}

	for (const g of grants) {
		if (desired.has(g.id) || result.outcome === 'limited') continue;
		const c = collab.get(g.id);
		const p = pending.get(g.id) ?? expired.get(g.id);
		const login = c?.login ?? p?.login ?? g.login;
		if (c && (org.has(g.id) || !GRANTABLE_ROLES.has(c.role))) {
			const reason = org.has(g.id) ? 'org member' : `role ${c.role}`;
			await tx.drop(
				g.id,
				entry('repo-access.revoke-skipped', { githubUserId: g.id, login, reason })
			);
			continue;
		}
		try {
			if (c) await gh.removeCollaborator(c.login);
			else if (p) await gh.cancelInvitation(p.invitationId);
		} catch (e) {
			if (stopped(e)) break;
			failures.push(`revoke ${login}: ${describe(e)}`);
			continue;
		}
		await tx.drop(g.id, entry('repo-access.revoked', { githubUserId: g.id, login }));
		result.revoked.push(login);
	}

	const toInvite = linked
		.filter((l) => !collab.has(l.id) && !pending.has(l.id) && !org.has(l.id))
		.sort((a, b) => Number(a.id) - Number(b.id));
	for (const l of toInvite) {
		if (result.outcome === 'limited') break;
		try {
			// By id, not the stored login: a login can be renamed and then taken by
			// someone else, and the invite is by login.
			const user = await gh.user(l.id);
			if (!user) continue;
			await tx.refreshLogins([user]);
			const stale = expired.get(l.id);
			if (stale) await gh.cancelInvitation(stale.invitationId);
			await tx.reserve(l.id, user.login);
			let answer;
			try {
				answer = await gh.invite(user.login, cfg.permission);
			} catch (e) {
				// A status means GitHub refused it; no status may mean it landed, so
				// the row stays and the next run finds the invitation or re-sends.
				if (e instanceof RepoCallError && e.status !== null) await tx.drop(l.id, null);
				throw e;
			}
			if (answer === 'existing') {
				await tx.drop(
					l.id,
					entry('repo-access.invite-hit-collaborator', { githubUserId: l.id, login: user.login })
				);
				failures.push(`invite ${user.login}: already a collaborator`);
				continue;
			}
			await tx.confirmInvite(
				l.id,
				user.login,
				entry('repo-access.invited', {
					githubUserId: l.id,
					login: user.login,
					permission: cfg.permission,
					memberId: l.memberId,
					...(stale ? { resent: true } : {})
				})
			);
			result.invited.push(user.login);
		} catch (e) {
			if (stopped(e)) break;
			failures.push(`invite ${l.login ?? l.id}: ${describe(e)}`);
		}
	}

	if (failures.length) {
		const detail = failures.join('; ');
		result.outcome = 'failed';
		result.detail = detail;
		log.error('repo-access.sync-failed', { repo: cfg.repo, detail });
		await tx.finish('failed', detail, entry('repo-access.sync-failed', { detail }));
		return result;
	}
	await tx.finish(result.outcome, result.detail, null);
	log.info('repo-access.synced', {
		repo: cfg.repo,
		outcome: result.outcome,
		invited: result.invited.length,
		accepted: result.accepted.length,
		revoked: result.revoked.length
	});
	return result;
}

// A RepoCallError carries only the call and the status, so it is safe to
// record. Anything else is this code's own failure, logged in full for whoever
// reads the log and summarized for the audit row and the admin page.
function describe(e: unknown): string {
	if (e instanceof RepoCallError) return e.message;
	log.error('repo-access.unexpected', { error: e as Error });
	return 'unexpected error, see the log';
}

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

// pg_try_advisory_lock, held on one connection for the whole run: two runs
// never overlap, on one replica or many, and the one that loses answers 'busy'.
const SYNC_LOCK_KEY = 4_607_003;

type Pool = { connect(): Promise<Client & { release(): void }> };

async function inTx(client: Client, fn: () => Promise<void>): Promise<void> {
	await client.query('BEGIN');
	try {
		await fn();
		await client.query('COMMIT');
	} catch (e) {
		await client.query('ROLLBACK').catch(() => {});
		throw e;
	}
}

function pgTx(client: Client): RepoAccessTx {
	const audited = (sql: string, values: unknown[], audit: AuditEntry | null) =>
		inTx(client, async () => {
			await client.query(sql, values);
			if (audit) await auditIn(client, audit);
		});
	return {
		async group(slug) {
			const { rows } = await client.query<{ id: string; slug: string }>(
				`SELECT id, slug FROM "group" WHERE slug = $1 AND status = 'active'`,
				[slug]
			);
			return rows[0] ?? null;
		},
		async linked(groupId) {
			const { rows } = await client.query<{ id: string; uid: string; login: string | null }>(
				`SELECT id, github_user_id::text AS uid, github_login AS login FROM member
				  WHERE group_id = $1 AND status = 'active' AND github_user_id IS NOT NULL`,
				[groupId]
			);
			return rows.map((r) => ({ memberId: r.id, id: r.uid, login: r.login }));
		},
		async grants() {
			const { rows } = await client.query<{ uid: string; login: string; state: GrantState }>(
				`SELECT github_user_id::text AS uid, login, state FROM repo_grant ORDER BY github_user_id`
			);
			return rows.map((r) => ({ id: r.uid, login: r.login, state: r.state }));
		},
		async refreshLogins(users) {
			if (!users.length) return;
			await refreshGithubLoginsIn(client, users);
			await client.query(
				`UPDATE repo_grant g SET login = u.login
				   FROM unnest($1::bigint[], $2::text[]) AS u(id, login)
				  WHERE g.github_user_id = u.id AND g.login <> u.login`,
				[users.map((u) => u.id), users.map((u) => u.login)]
			);
		},
		reserve: (id, login) =>
			audited(
				`INSERT INTO repo_grant (github_user_id, login, state) VALUES ($1, $2, 'invited')
				 ON CONFLICT (github_user_id) DO UPDATE
				   SET login = EXCLUDED.login, state = 'invited', invited_at = now(), granted_at = NULL`,
				[id, login],
				null
			),
		confirmInvite: (id, login, audit) =>
			audited(
				`UPDATE repo_grant SET login = $2, invited_at = now() WHERE github_user_id = $1`,
				[id, login],
				audit
			),
		markGranted: (id, login, audit) =>
			audited(
				`UPDATE repo_grant SET login = $2, state = 'granted', granted_at = now()
				  WHERE github_user_id = $1`,
				[id, login],
				audit
			),
		drop: (id, audit) => audited(`DELETE FROM repo_grant WHERE github_user_id = $1`, [id], audit),
		finish: (outcome, detail, audit) =>
			audited(
				`INSERT INTO repo_sync (id, ran_at, outcome, detail) VALUES (true, now(), $1, $2)
				 ON CONFLICT (id) DO UPDATE SET ran_at = now(), outcome = $1, detail = $2`,
				[outcome, detail],
				audit
			)
	};
}

export function pgRepoAccessStore(pool: Pool): RepoAccessStore {
	return {
		async locked(fn) {
			const client = await pool.connect();
			try {
				const { rows } = await client.query<{ ok: boolean }>(
					'SELECT pg_try_advisory_lock($1) AS ok',
					[SYNC_LOCK_KEY]
				);
				if (!rows[0]?.ok) return 'busy';
				try {
					return await fn(pgTx(client));
				} finally {
					await client.query('SELECT pg_advisory_unlock($1)', [SYNC_LOCK_KEY]);
				}
			} finally {
				client.release();
			}
		}
	};
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

let appEnv: Record<string, string | undefined> = process.env;
let defaultClient: RepoClient | null = null;
function repoClient(cfg: RepoAccessConfig): RepoClient {
	return (defaultClient ??= createRepoClient(githubAppConfig(appEnv), cfg.repo, {
		userAgent: site.domain
	}));
}

const BUSY: SyncResult = { outcome: 'busy', invited: [], accepted: [], revoked: [], detail: null };

// One run. Null when the feature is off. Throws only on a Postgres failure;
// every GitHub failure is an outcome.
export async function syncRepoAccess(
	opts: {
		config?: RepoAccessConfig | null;
		client?: RepoClient;
		store?: RepoAccessStore;
		actor?: Actor;
	} = {}
): Promise<SyncResult | null> {
	const cfg = opts.config === undefined ? REPO_ACCESS : opts.config;
	if (!cfg) return null;
	const store = opts.store ?? pgRepoAccessStore((await pg()).pgPool());
	const out = await store.locked((tx) =>
		run(cfg, opts.client ?? repoClient(cfg), tx, opts.actor ?? SYSTEM)
	);
	return out === 'busy' ? BUSY : out;
}

const BUSY_RETRY_MS = 60_000;
let running: Promise<void> | null = null;
// The reason behind the request that arrived during a run, if one did.
let again: string | null = null;

// Fire and forget, for the writes that change who should have access: an
// approval, a removal, a GitHub connect or disconnect. Never throws and never
// waits, so a GitHub outage cannot fail the write that asked. Requests that
// arrive during a run fold into one more run after it.
export function requestRepoSync(
	reason: string,
	sync: typeof syncRepoAccess = syncRepoAccess
): void {
	if (!REPO_ACCESS && sync === syncRepoAccess) return;
	if (running) {
		again = reason;
		return;
	}
	running = (async () => {
		try {
			const r = await sync();
			if (r?.outcome === 'busy') {
				log.info('repo-access.busy', { reason, retryInMs: BUSY_RETRY_MS });
				setTimeout(() => requestRepoSync(reason, sync), BUSY_RETRY_MS).unref();
			}
		} catch (e) {
			log.error('repo-access.sync-error', { reason, error: e as Error });
		}
	})().finally(() => {
		running = null;
		const next = again;
		again = null;
		if (next) requestRepoSync(next, sync);
	});
}

export const SYNC_EVERY_MS = 60 * 60 * 1000;
const SYNC_FIRST_MS = 60 * 1000;
let timerStarted = false;

// Hourly, so a change no trigger saw (an import that removed members, an
// invitation accepted on GitHub) still lands within the hour.
export function startRepoAccessSync(e: Record<string, string | undefined> = process.env): void {
	appEnv = e;
	if (!REPO_ACCESS || timerStarted) return;
	timerStarted = true;
	schedulePrune(async () => requestRepoSync('timer'), {
		firstMs: SYNC_FIRST_MS,
		everyMs: SYNC_EVERY_MS
	});
}

// ---------------------------------------------------------------------------
// Readers for the pages
// ---------------------------------------------------------------------------

export async function grantStateFor(memberId: string): Promise<GrantState | null> {
	const { query } = await pg();
	const { rows } = await query<{ state: GrantState }>(
		`SELECT g.state FROM repo_grant g JOIN member m ON m.github_user_id = g.github_user_id
		  WHERE m.id = $1`,
		[memberId]
	);
	return rows[0]?.state ?? null;
}

export type LinkedMemberRow = {
	id: string;
	name: string;
	login: string | null;
	state: GrantState | null;
};

export async function repoAccessOverview(groupId: string): Promise<{
	members: LinkedMemberRow[];
	lastRun: { at: string; outcome: string; detail: string | null } | null;
}> {
	const { query } = await pg();
	const members = await query<LinkedMemberRow>(
		`SELECT m.id, coalesce(m.name, '') AS name, m.github_login AS login, g.state
		   FROM member m LEFT JOIN repo_grant g ON g.github_user_id = m.github_user_id
		  WHERE m.group_id = $1 AND m.status = 'active' AND m.github_user_id IS NOT NULL
		  ORDER BY lower(coalesce(m.name, '')), m.id`,
		[groupId]
	);
	const last = await query<{ at: Date; outcome: string; detail: string | null }>(
		`SELECT ran_at AS at, outcome, detail FROM repo_sync WHERE id`
	);
	const r = last.rows[0];
	return {
		members: members.rows,
		lastRun: r ? { at: new Date(r.at).toISOString(), outcome: r.outcome, detail: r.detail } : null
	};
}
