// Members of one group with a linked GitHub account and an approved access
// request (repo-access-requests.ts) become collaborators on one repo, and stop
// being collaborators when they stop being members, give up or lose the
// approval, or are blocked. Off unless the skin carries `repo_access`.
//
// The one rule everything here serves: this never lowers or removes access it
// did not grant. GitHub's add-collaborator call also sets the permission of
// someone already on the repo, so it is made only for an id in none of the
// repo's actual sets (collaborators of every affiliation, pending invitations,
// members of the owning org), and only after every one of those reads
// succeeded. A revoke needs a repo_grant row for this repo, which only an
// invite made here writes, and is skipped for a collaborator whose role is
// above what this feature can grant or who belongs to the owning org: someone
// else has given that person access since.
//
// Organization-owned repositories only. GitHub ignores the requested
// permission on a personal repository and gives every collaborator write, so
// a run against one stops before it invites or revokes anyone.
//
// A row is written before each invite, and until GitHub's answer is recorded
// it is only a reservation. It becomes a grant on one piece of evidence: an
// invitation GitHub shows this app's bot sent. Someone holding access with no
// such invitation may have been added by anyone, so the reservation is dropped
// and audited as unconfirmed rather than adopted: that person's access may
// outlive their membership, which is the cost of never removing access this
// feature cannot prove it granted. A refused invite leaves the same
// reservation, so however many of its cleanup writes fail, it can never claim
// someone an admin adds later.
//
// GitHub has no create-only add and no conditional write, so that rule holds
// against the state a run read. Runs here are serialized; a GitHub admin or
// another integration writing between the read and the PUT is outside it. The
// run narrows that window: it re-reads the one account just before inviting,
// and cancels at once an invitation GitHub reports going to a different id.
//
// No $env import, so the modules that trigger a sync stay loadable outside
// Vite. hooks.server.ts hands the env record to startRepoAccessSync: under
// `vite dev`, .env reaches $env/dynamic/private and not process.env.

import { repo_access, site } from '$skin/skin.yaml';
import { auditIn, type AuditEntry } from '$lib/server/audit-core';
import {
	RepoCallError,
	createRepoClient,
	githubAppConfig,
	type Invitation,
	type RepoClient,
	type RepoUser
} from '$lib/server/github-app';
import { log } from '$lib/server/log';
import { refreshGithubLoginsIn, type Client } from '$lib/server/member-write-core';

// Loaded on first use: the writes that trigger a sync import this module, and
// with the feature off nothing here ever needs a pool.
const pg = () => import('$lib/server/postgres');

export type RepoPermission = 'pull' | 'triage';
export type RepoAccessMode = 'automatic' | 'confirmed';
export type RepoAccessConfig = {
	repo: string;
	group: string;
	permission: RepoPermission;
	mode?: RepoAccessMode;
};

export function repoAccessConfig(
	block: typeof repo_access = repo_access,
	defaultGroup: string = site.default_group
): RepoAccessConfig | null {
	if (!block) return null;
	return {
		repo: block.repo,
		group: block.group ?? defaultGroup,
		permission: block.permission ?? 'pull',
		// Unset reads as confirmed (repo-access-requests.ts) until an admin picks one.
		...(block.mode ? { mode: block.mode } : {})
	};
}

export const REPO_ACCESS = repoAccessConfig();

// The roles GitHub reports for the two permissions a grant can carry. A
// collaborator holding any other role was raised by someone else.
const GRANTABLE_ROLES = new Set(['read', 'pull', 'triage']);

export type GrantState = 'invited' | 'granted';
// `unconfirmed` marks a row written before an invite whose answer never
// proved whether it landed: the invite audit is still owed. `revoked` marks a
// row whose revoke GitHub completed and whose audit is written, but whose
// deletion has not committed: only the ledger cleanup is left.
// `invitedAt` keys the acceptance audit, so recording one acceptance twice
// writes one row.
export type Grant = {
	id: string;
	login: string;
	state: GrantState;
	unconfirmed?: boolean;
	revoked?: boolean;
	invitedAt?: string;
};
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
	// Throws ForeignGrantsError when a grant belongs to a different repo.
	grants(repo: string): Promise<Grant[]>;
	refreshLogins(users: readonly RepoUser[]): Promise<void>;
	reserve(id: string, login: string, repo: string): Promise<void>;
	// Both commit their audit row before they change the grant row, and write
	// that audit at most once per invitation (meta.invitationId) or per
	// acceptance (meta.invitedAt): a grant row that fails to change keeps an
	// audit row that a retry or a later run will not duplicate.
	confirmInvite(id: string, login: string, audit: AuditEntry): Promise<void>;
	markGranted(id: string, login: string, audit: AuditEntry): Promise<void>;
	drop(id: string, audit: AuditEntry | null): Promise<void>;
	// Records a completed revoke when the transaction that deletes its row
	// failed: the audit and a mark on the row commit together, so a later run
	// only deletes the row and never audits the revoke again. A store without
	// it cannot keep that audit through a failed deletion.
	markRevoked?(id: string, audit: AuditEntry): Promise<void>;
	// The outcome the run before this one recorded, so a failure streak notifies once.
	lastOutcome?(): Promise<SyncResult['outcome'] | null>;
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

// repo_grant rows made on a repo other than the configured one. Acting on them
// against the configured repo would remove access this feature never granted
// there, so the run stops until an operator settles them.
export class ForeignGrantsError extends Error {
	constructor(readonly repos: string[]) {
		super(
			`repo_grant holds grants made on ${repos.join(', ')}, not the configured repo. ` +
				`Nothing was changed. Restore repo_access.repo, or revoke those grants by hand and delete their rows.`
		);
		this.name = 'ForeignGrantsError';
	}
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
	let group: { id: string; slug: string } | null = null;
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
	try {
		group = await tx.group(cfg.group);
		if (!group) return await fail(`no active group "${cfg.group}"`);
		return await reconcile(cfg, gh, tx, group.id, result, entry, fail);
	} catch (e) {
		// A database write failed and its transaction rolled back, which leaves the
		// connection usable, so the failed run is still recorded. GitHub may hold a
		// change whose row never committed; the next run settles it from the rows.
		const detail =
			`the run stopped on a database error, after ${result.invited.length} invite(s) and ` +
			`${result.revoked.length} revoke(s) recorded; GitHub may hold one more change ` +
			`that the next run records: ${describe(e)}`;
		result.outcome = 'failed';
		result.detail = detail;
		log.error('repo-access.sync-failed', { repo: cfg.repo, detail });
		try {
			await tx.finish('failed', detail, entry('repo-access.sync-failed', { detail }));
		} catch (recordError) {
			log.error('repo-access.failure-unrecorded', { repo: cfg.repo, error: recordError as Error });
		}
		throw e;
	}
}

async function reconcile(
	cfg: RepoAccessConfig,
	gh: RepoClient,
	tx: RepoAccessTx,
	groupId: string,
	result: SyncResult,
	entry: (action: string, meta: Record<string, unknown>) => AuditEntry,
	fail: (detail: string, limited?: boolean) => Promise<SyncResult>
): Promise<SyncResult> {
	let grants: Grant[];
	try {
		grants = await tx.grants(cfg.repo);
	} catch (e) {
		if (e instanceof ForeignGrantsError) return fail(e.message);
		throw e;
	}

	const unread = (e: unknown) =>
		fail(
			`reading the repo's access failed, so nothing was revoked: ${describe(e)}`,
			e instanceof RepoCallError && e.limited
		);
	let owner: { login: string; organization: boolean };
	try {
		owner = await gh.owner();
	} catch (e) {
		return unread(e);
	}
	// GitHub ignores `permission` on a personal repository and gives every
	// collaborator write, so no invite there can stay within pull or triage.
	if (!owner.organization) {
		const detail =
			`repo_access supports organization-owned repositories only, and ${owner.login} is a ` +
			`personal account: GitHub gives every collaborator on a personal repository write ` +
			`access, whatever permission is asked for. Nothing was invited or revoked.`;
		result.outcome = 'failed';
		result.detail = detail;
		log.error('repo-access.refused', {
			repo: cfg.repo,
			owner: owner.login,
			reason: 'personal-repository'
		});
		await tx.finish(
			'failed',
			detail,
			entry('repo-access.refused', { owner: owner.login, reason: 'personal-repository', detail })
		);
		return result;
	}

	let collaborators, invitations, orgMembers: RepoUser[];
	try {
		[collaborators, invitations, orgMembers] = await Promise.all([
			gh.collaborators(),
			gh.invitations(),
			gh.orgMembers(owner.login)
		]);
	} catch (e) {
		return unread(e);
	}

	const collab = new Map(collaborators.map((c) => [c.id, c]));
	const pending = new Map(invitations.filter((i) => !i.expired).map((i) => [i.id, i]));
	const expired = new Map(invitations.filter((i) => i.expired).map((i) => [i.id, i]));
	const org = new Map(orgMembers.map((m) => [m.id, m]));
	const linked = await tx.linked(groupId);
	const desired = new Map(linked.map((l) => [l.id, l]));

	await tx.refreshLogins(
		[...collaborators, ...invitations, ...orgMembers].filter((u) => desired.has(u.id))
	);

	// Revokes wait until every read of GitHub this run made has succeeded, and
	// none happen once GitHub has said to stop making requests. An invitation
	// cap (a 422) stops invites only: revokes are not invitations.
	// The limit is the run's, not the handler's that saw it: stopped() runs
	// before any database cleanup of the refused call, so a cleanup that fails
	// cannot replace the limit with its own error and let the next invite go.
	let readFailed = false;
	let rateLimited = false;
	let stopSignal: RepoCallError | null = null;
	const stopped = (e: unknown) => {
		if (e === stopSignal) return true;
		if (e instanceof RepoCallError && e.limited) {
			stopSignal = e;
			if (e.status !== 422) rateLimited = true;
			result.outcome = 'limited';
			result.detail = describe(e);
			log.warn('repo-access.limited', { repo: cfg.repo, detail: result.detail });
			return true;
		}
		return false;
	};
	const read = async <T>(call: string, fn: () => Promise<T>): Promise<T> => {
		try {
			return await fn();
		} catch (e) {
			if (!(e instanceof RepoCallError && e.limited)) {
				readFailed = true;
				log.error('repo-access.read-failed', { repo: cfg.repo, call, detail: describe(e) });
			}
			throw e;
		}
	};
	const invitedEntry = (id: string, login: string, extra: Record<string, unknown> = {}) =>
		entry('repo-access.invited', {
			githubUserId: id,
			login,
			permission: cfg.permission,
			...(desired.get(id) ? { memberId: desired.get(id)!.memberId } : {}),
			...extra
		});

	const failures: string[] = [];

	// Read once, and only when a reservation meets an invitation. Null when the
	// read failed, which counts against this run's revokes like any other read.
	let bot: Promise<string | null> | null = null;
	const sentByApp = async (inv: Invitation): Promise<boolean | null> => {
		bot ??= read('app', () => gh.appBot()).catch((e) => {
			stopped(e);
			return null;
		});
		const login = await bot;
		if (login === null) return null;
		return inv.inviter !== null && inv.inviter.toLowerCase() === login.toLowerCase();
	};

	// A reservation GitHub shows access for, with no invitation from this app
	// behind it: no grant is kept, and the admin page lists the account as not
	// managed here.
	const disown = async (id: string, login: string, seenAs: 'collaborator' | 'invitation') => {
		log.warn('repo-access.grant-unconfirmed', { repo: cfg.repo, githubUserId: id, login, seenAs });
		await tx.drop(id, entry('repo-access.grant-unconfirmed', { githubUserId: id, login, seenAs }));
	};

	// GitHub has settled something: it made a change, refused an invite, or
	// shows an acceptance. That fact must outlive the transaction meant to
	// record it, or a later snapshot decides it instead: a refused invite's
	// reservation would claim whoever an admin adds next, and an acceptance
	// whose access is gone by then would never be audited. When the
	// transaction rolls back, `fallback` records it on its own; when the
	// database refuses that too, the loss is logged with the account. The run
	// still fails on the first error.
	const completed = async (
		meta: Record<string, unknown>,
		record: () => Promise<void>,
		fallback: (() => Promise<void>) | undefined = record
	) => {
		try {
			await record();
		} catch (e) {
			try {
				if (!fallback) throw new Error('the store cannot record a completion on its own');
				await fallback();
			} catch (again) {
				log.error('repo-access.completion-unrecorded', {
					repo: cfg.repo,
					...meta,
					error: again as Error
				});
			}
			throw e;
		}
	};

	// After an invite whose answer proved nothing: if the invitation is there,
	// record it and its audit now. A failed read leaves the row unconfirmed for
	// the next run, which checks again, and counts against this run's revokes.
	const recoverInvite = async (id: string, resent: boolean) => {
		let found: Invitation | undefined;
		try {
			found = (await read('invitations', () => gh.invitations())).find(
				(i) => i.id === id && !i.expired
			);
		} catch (e) {
			stopped(e);
			return;
		}
		if (!found) return;
		const ours = await sentByApp(found);
		if (ours === null) return;
		if (!ours) return disown(id, found.login, 'invitation');
		const audit = invitedEntry(id, found.login, {
			recovered: true,
			invitationId: found.invitationId,
			...(resent ? { resent: true } : {})
		});
		await completed({ action: 'invited', githubUserId: id }, () =>
			tx.confirmInvite(id, found.login, audit)
		);
		result.invited.push(found.login);
	};

	// GitHub sent the invitation to an account other than the one wanted: the
	// login was reassigned between the lookup and the PUT. Cancel it at once,
	// keep no grant for either id, and say so.
	const misdirected = async (wanted: string, invitee: RepoUser, invitationId: number) => {
		let canceled = true;
		try {
			await gh.cancelInvitation(invitationId);
		} catch (e) {
			canceled = false;
			stopped(e);
			log.error('repo-access.cancel-failed', { repo: cfg.repo, detail: describe(e) });
		}
		const meta = {
			githubUserId: wanted,
			inviteeId: invitee.id,
			login: invitee.login,
			canceled
		};
		const audit = entry('repo-access.invite-misdirected', meta);
		await completed({ action: 'invite-misdirected', githubUserId: wanted }, () =>
			tx.drop(wanted, audit)
		);
		log.error('repo-access.invite-misdirected', { repo: cfg.repo, ...meta });
		failures.push(
			`invite ${invitee.login}: GitHub invited id ${invitee.id}, not ${wanted}; ` +
				(canceled ? 'canceled' : 'cancel it by hand')
		);
	};

	// Revokes already audited by a run whose row deletion rolled back. Whoever
	// holds access now got it from someone else, or gets it from the invite
	// below as a new grant.
	for (const g of grants) if (g.revoked) await tx.drop(g.id, null);
	grants = grants.filter((g) => !g.revoked);

	// Reservations GitHub shows something for. Only an invitation from this app
	// makes one a grant, and its audit, never written, is written once here. A
	// reservation GitHub shows nothing for is left: re-sent while wanted,
	// dropped at the revokes once not.
	const disowned = new Set<string>();
	for (const g of grants) {
		if (!g.unconfirmed) continue;
		const inv = pending.get(g.id) ?? expired.get(g.id);
		const c = collab.get(g.id);
		if (inv) {
			const ours = await sentByApp(inv);
			if (ours === null) continue;
			if (ours) {
				const audit = invitedEntry(g.id, inv.login, {
					recovered: true,
					invitationId: inv.invitationId
				});
				await completed({ action: 'invited', githubUserId: g.id }, () =>
					tx.confirmInvite(g.id, inv.login, audit)
				);
				g.unconfirmed = false;
				result.invited.push(inv.login);
				continue;
			}
		} else if (!c) continue;
		await disown(g.id, (c ?? inv)!.login, c ? 'collaborator' : 'invitation');
		disowned.add(g.id);
	}
	grants = grants.filter((g) => !disowned.has(g.id));

	// Every acceptance this snapshot shows is taken before any is recorded, and
	// each is recorded on its own: a failure for one account fails the run but
	// leaves the others' audits written. Before any revoke, so an acceptance by
	// someone who has since left is recorded ahead of the removal it precedes.
	const acceptances = grants.flatMap((g) => {
		const c = collab.get(g.id);
		return g.state === 'invited' && !g.unconfirmed && c ? [{ g, login: c.login }] : [];
	});
	for (const { g, login } of acceptances) {
		const audit = entry('repo-access.accepted', {
			githubUserId: g.id,
			login,
			...(g.invitedAt ? { invitedAt: g.invitedAt } : {})
		});
		try {
			await tx.markGranted(g.id, login, audit);
		} catch (e) {
			failures.push(`record acceptance ${login}: ${describe(e)}`);
			try {
				await tx.markGranted(g.id, login, audit);
			} catch (again) {
				log.error('repo-access.completion-unrecorded', {
					repo: cfg.repo,
					action: 'accepted',
					githubUserId: g.id,
					login,
					error: again as Error
				});
				continue;
			}
		}
		g.state = 'granted';
		result.accepted.push(login);
	}

	const toInvite = linked
		.filter((l) => !collab.has(l.id) && !pending.has(l.id) && !org.has(l.id))
		.sort((a, b) => Number(a.id) - Number(b.id));
	for (const l of toInvite) {
		if (stopSignal) break;
		try {
			// By id, not the stored login: a login can be renamed and then taken by
			// someone else, and the invite is by login.
			const user = await read('user', () => gh.user(l.id));
			if (!user) continue;
			await tx.refreshLogins([user]);
			// The snapshot is minutes old by now. Anyone who gained access since,
			// or a login that now names another account, is left alone.
			const now = await read('permission', () => gh.access(user.login));
			if (now && now.id !== null && now.id !== l.id) {
				failures.push(`invite ${user.login}: the login now names GitHub id ${now.id}`);
				continue;
			}
			if (now && now.permission !== 'none') {
				log.info('repo-access.invite-skipped', {
					repo: cfg.repo,
					githubUserId: l.id,
					login: user.login,
					permission: now.permission
				});
				continue;
			}
			const stale = expired.get(l.id);
			if (stale) await gh.cancelInvitation(stale.invitationId);
			await tx.reserve(l.id, user.login, cfg.repo);
			let answer;
			try {
				answer = await gh.invite(user.login, cfg.permission);
			} catch (e) {
				stopped(e);
				// Only a 4xx proves GitHub refused it. No answer, or a 5xx, may mean
				// it landed: the row stays, and if a fresh read shows the invitation
				// it is recorded now, otherwise by whichever run next sees it.
				try {
					if (e instanceof RepoCallError && e.status !== null && e.status < 500) {
						await completed({ action: 'invite-refused', githubUserId: l.id }, () =>
							tx.drop(l.id, null)
						);
					} else {
						await recoverInvite(l.id, stale !== undefined);
					}
				} catch (cleanup) {
					failures.push(
						`invite ${user.login}: recording GitHub's answer failed: ${describe(cleanup)}`
					);
				}
				throw e;
			}
			if (answer.kind === 'existing') {
				const audit = entry('repo-access.invite-hit-collaborator', {
					githubUserId: l.id,
					login: user.login
				});
				await completed({ action: 'invite-hit-collaborator', githubUserId: l.id }, () =>
					tx.drop(l.id, audit)
				);
				failures.push(`invite ${user.login}: already a collaborator`);
				continue;
			}
			if (!answer.invitee || answer.invitationId === null) {
				await recoverInvite(l.id, stale !== undefined);
				failures.push(`invite ${user.login}: GitHub's answer named no invitee`);
				continue;
			}
			if (answer.invitee.id !== l.id) {
				await misdirected(l.id, answer.invitee, answer.invitationId);
				continue;
			}
			const audit = invitedEntry(l.id, user.login, {
				invitationId: answer.invitationId,
				...(stale ? { resent: true } : {})
			});
			await completed({ action: 'invited', githubUserId: l.id }, () =>
				tx.confirmInvite(l.id, user.login, audit)
			);
			result.invited.push(user.login);
		} catch (e) {
			if (stopped(e)) break;
			failures.push(`invite ${l.login ?? l.id}: ${describe(e)}`);
		}
	}

	if (readFailed) {
		failures.push("a read of the repo's access failed, so nothing was revoked");
	} else if (!rateLimited) {
		for (const g of grants) {
			if (desired.has(g.id)) continue;
			const c = collab.get(g.id);
			const p = pending.get(g.id) ?? expired.get(g.id);
			const login = c?.login ?? p?.login ?? g.login;
			if (!c && !p && g.unconfirmed) {
				// The invite never landed, so there is nothing to revoke or audit.
				await tx.drop(g.id, null);
				continue;
			}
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
			const audit = entry('repo-access.revoked', { githubUserId: g.id, login });
			await completed(
				{ action: 'revoked', githubUserId: g.id, login },
				() => tx.drop(g.id, audit),
				tx.markRevoked && (() => tx.markRevoked!(g.id, audit))
			);
			result.revoked.push(login);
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

// The member `m` has an approval for the GitHub id it links now, and neither
// the member nor that id is blocked in its group. The approval names the id,
// so relinking another account never carries it over.
const WANTED_SQL = `EXISTS (
	  SELECT 1 FROM repo_access_request r
	   WHERE r.member_id = m.id AND r.github_user_id = m.github_user_id AND r.state = 'approved'
	) AND NOT EXISTS (
	  SELECT 1 FROM github_block b
	   WHERE b.group_id = m.group_id
	     AND (b.member_id = m.id OR b.github_user_id = m.github_user_id)
	)`;

// GitHub treats owner/name case-insensitively, and so does the grant check.
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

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
	// The audit commits on its own, ahead of the row change it describes, and
	// is skipped when a row for the same event (action, account, repository and
	// `key`) is already there. Runs hold the sync lock, so no two check at once.
	const auditFirst = async (
		key: 'invitationId' | 'invitedAt',
		audit: AuditEntry,
		sql: string,
		values: unknown[]
	) => {
		const meta = audit.meta ?? {};
		await inTx(client, async () => {
			if (meta[key] !== undefined) {
				const { rows } = await client.query(
					`SELECT 1 FROM audit_event
					  WHERE group_id IS NOT DISTINCT FROM $1 AND action = $2
					    AND meta->>'githubUserId' = $3 AND lower(meta->>'repo') = lower($4)
					    AND meta->>$5 = $6
					  LIMIT 1`,
					[audit.groupId, audit.action, meta.githubUserId, meta.repo, key, String(meta[key])]
				);
				if (rows.length) return;
			}
			await auditIn(client, audit);
		});
		await audited(sql, values, null);
	};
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
				`SELECT m.id, m.github_user_id::text AS uid, m.github_login AS login FROM member m
				  WHERE m.group_id = $1 AND m.status = 'active' AND m.github_user_id IS NOT NULL
				    AND ${WANTED_SQL}`,
				[groupId]
			);
			return rows.map((r) => ({ memberId: r.id, id: r.uid, login: r.login }));
		},
		async grants(repo) {
			const { rows } = await client.query<{
				uid: string;
				login: string;
				state: GrantState;
				repo: string;
				unconfirmed: boolean;
				revoked: boolean;
				invited_at: string | null;
			}>(
				`SELECT github_user_id::text AS uid, login, state, repo, invited_at IS NULL AS unconfirmed,
				        revoked_at IS NOT NULL AS revoked,
				        to_char(invited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS invited_at
				   FROM repo_grant ORDER BY github_user_id`
			);
			const foreign = [
				...new Set(rows.filter((r) => !r.revoked && !sameRepo(r.repo, repo)).map((r) => r.repo))
			];
			if (foreign.length) throw new ForeignGrantsError(foreign);
			return rows.map((r) => ({
				id: r.uid,
				login: r.login,
				state: r.state,
				...(r.unconfirmed ? { unconfirmed: true } : {}),
				...(r.revoked ? { revoked: true } : {}),
				...(r.invited_at ? { invitedAt: r.invited_at } : {})
			}));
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
		reserve: (id, login, repo) =>
			audited(
				`INSERT INTO repo_grant (github_user_id, login, state, repo, invited_at)
				 VALUES ($1, $2, 'invited', $3, NULL)
				 ON CONFLICT (github_user_id) DO UPDATE
				   SET login = EXCLUDED.login, state = 'invited', repo = EXCLUDED.repo,
				       invited_at = NULL, granted_at = NULL, revoked_at = NULL`,
				[id, login, repo],
				null
			),
		confirmInvite: (id, login, audit) =>
			auditFirst(
				'invitationId',
				audit,
				`UPDATE repo_grant SET login = $2, invited_at = now() WHERE github_user_id = $1`,
				[id, login]
			),
		markGranted: (id, login, audit) =>
			auditFirst(
				'invitedAt',
				audit,
				`UPDATE repo_grant SET login = $2, state = 'granted', granted_at = now()
				  WHERE github_user_id = $1`,
				[id, login]
			),
		drop: (id, audit) => audited(`DELETE FROM repo_grant WHERE github_user_id = $1`, [id], audit),
		markRevoked: (id, audit) =>
			audited(`UPDATE repo_grant SET revoked_at = now() WHERE github_user_id = $1`, [id], audit),
		lastOutcome: async () => {
			const { rows } = await client.query<{ outcome: SyncResult['outcome'] }>(
				`SELECT outcome FROM repo_sync WHERE id`
			);
			return rows[0]?.outcome ?? null;
		},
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

// The sync's own client, for the account reads a request and a block make.
export function repoAccessClient(): RepoClient | null {
	return REPO_ACCESS ? repoClient(REPO_ACCESS) : null;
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
		notify?: (n: FailureNotice) => Promise<void>;
	} = {}
): Promise<SyncResult | null> {
	const cfg = opts.config === undefined ? REPO_ACCESS : opts.config;
	if (!cfg) return null;
	const store = opts.store ?? pgRepoAccessStore((await pg()).pgPool());
	const notify = opts.notify ?? notifyOperators;
	const out = await store.locked(async (tx) => {
		const before = tx.lastOutcome ? await tx.lastOutcome().catch(() => null) : null;
		let r: SyncResult;
		try {
			r = await run(cfg, opts.client ?? repoClient(cfg), tx, opts.actor ?? SYSTEM);
		} catch (e) {
			if (before !== 'failed') await tellOperators(notify, cfg, describeThrown(e));
			throw e;
		}
		if (r.outcome === 'failed' && before !== 'failed')
			await tellOperators(notify, cfg, r.detail ?? 'unknown failure');
		return r;
	});
	return out === 'busy' ? BUSY : out;
}

// What a person does about a failed run. Every failure maps to one of these,
// so the admin page and the email never send anyone to the logs.
export type FailureAction = { kind: 'wait' | 'github-app' | 'config'; text: string };

export function failureAction(detail: string | null): FailureAction {
	const d = detail ?? '';
	if (
		/answered (401|404)\b/.test(d) ||
		(/answered 403\b/.test(d) && !/rate or invitation limit/.test(d))
	)
		return {
			kind: 'github-app',
			text:
				'GitHub refused the app. A site operator needs to check that the GitHub App still exists, ' +
				'is installed on the repository, and that GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_B64 match it ' +
				'(docs/features.md, Repo access). Then press Sync now.'
		};
	if (
		/organization-owned repositories only|no active group|repo_grant holds grants made on/.test(d)
	)
		return {
			kind: 'config',
			text:
				"The site's repo_access setting doesn't match the repository or group. A site operator needs " +
				'to correct repo_access in skin.yaml (docs/features.md, Repo access) and redeploy.'
		};
	return {
		kind: 'wait',
		text:
			'Nothing to do unless it keeps failing: the next automatic sync runs within the hour, ' +
			'or press Sync now to retry.'
	};
}

export type FailureNotice = { repo: string; group: string; detail: string; action: FailureAction };

async function notifyOperators(n: FailureNotice): Promise<void> {
	// Loaded on first use: both read SvelteKit's $env, which plain Node tests lack.
	const { sendRepoSyncFailureNotice } = await import('$lib/server/email');
	const { siteUrl } = await import('$lib/site');
	const sent = await sendRepoSyncFailureNotice({
		...n,
		adminUrl: `${siteUrl(appEnv.ORIGIN)}/group/${n.group}/admin/repo-access`
	});
	if (!sent) log.warn('repo-access.failure-unwatched', { repo: n.repo });
}

// Best effort: a mail failure is logged and never changes the run's outcome.
async function tellOperators(
	notify: (n: FailureNotice) => Promise<void>,
	cfg: RepoAccessConfig,
	detail: string
): Promise<void> {
	try {
		await notify({ repo: cfg.repo, group: cfg.group, detail, action: failureAction(detail) });
	} catch (e) {
		log.error('repo-access.notify-failed', { repo: cfg.repo, error: e as Error });
	}
}

function describeThrown(e: unknown): string {
	return e instanceof RepoCallError ? e.message : 'the run stopped on a database error';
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
	// Only the first run is staggered, so replicas booted together do not all
	// reach for the lock at once. The repeat is exactly hourly: the audit
	// pruner's scheduler adds jitter to every repetition, which would stretch
	// "within the hour" to 70 minutes.
	setTimeout(
		() => {
			setInterval(() => requestRepoSync('timer'), SYNC_EVERY_MS).unref();
			requestRepoSync('timer');
		},
		SYNC_FIRST_MS + Math.floor(Math.random() * SYNC_FIRST_MS)
	).unref();
}

// ---------------------------------------------------------------------------
// Readers for the pages
// ---------------------------------------------------------------------------

export async function grantStateFor(
	memberId: string,
	repo: string | undefined = REPO_ACCESS?.repo
): Promise<GrantState | null> {
	if (!repo) return null;
	const { query } = await pg();
	const { rows } = await query<{ state: GrantState }>(
		`SELECT g.state FROM repo_grant g JOIN member m ON m.github_user_id = g.github_user_id
		  WHERE m.id = $1 AND lower(g.repo) = lower($2) AND g.revoked_at IS NULL`,
		[memberId, repo]
	);
	return rows[0]?.state ?? null;
}

// `unmanaged`: no grant, and a run found the account holding access this
// feature could not prove it granted (repo-access.grant-unconfirmed), so the
// sync will neither invite nor remove them. Such a row stays listed with or
// without an approval, because the access stays on GitHub until someone
// removes it there. `wanted`: the sync wants this member; a row with a grant
// and without it is one the next run revokes. `githubUserId` and `requestId`
// (the approval, when there is one) are what the row's Remove access form
// names, so it acts on the account and approval the admin saw.
export type LinkedMemberRow = {
	id: string;
	name: string;
	login: string | null;
	state: GrantState | null;
	unmanaged?: boolean;
	wanted?: boolean;
	githubUserId?: string;
	requestId?: string | null;
};

export async function repoAccessOverview(
	groupId: string,
	repo: string = REPO_ACCESS?.repo ?? ''
): Promise<{
	members: LinkedMemberRow[];
	lastRun: { at: string; outcome: string; detail: string | null } | null;
}> {
	const { query } = await pg();
	const members = await query<LinkedMemberRow>(
		`SELECT id, name, login, state, wanted, unmanaged, "githubUserId", "requestId" FROM (
		   SELECT m.id, coalesce(m.name, '') AS name, m.github_login AS login, g.state,
		          ${WANTED_SQL} AS wanted,
		          g.state IS NULL AND EXISTS (
		            SELECT 1 FROM audit_event a
		             WHERE a.group_id = m.group_id AND a.action = 'repo-access.grant-unconfirmed'
		               AND a.meta->>'githubUserId' = m.github_user_id::text
		               AND lower(a.meta->>'repo') = lower($2)
		          ) AS unmanaged,
		          m.github_user_id::text AS "githubUserId",
		          (SELECT r.id FROM repo_access_request r
		            WHERE r.member_id = m.id AND r.github_user_id = m.github_user_id
		              AND r.state = 'approved') AS "requestId"
		     FROM member m LEFT JOIN repo_grant g
		       ON g.github_user_id = m.github_user_id AND lower(g.repo) = lower($2)
		      AND g.revoked_at IS NULL
		    WHERE m.group_id = $1 AND m.status = 'active' AND m.github_user_id IS NOT NULL
		 ) x
		  WHERE state IS NOT NULL OR wanted OR unmanaged
		  ORDER BY lower(name), id`,
		[groupId, repo]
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
