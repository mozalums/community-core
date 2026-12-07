// What decides who the repo access sync wants (repo-access.ts): a member asks
// for access, the request is approved at once or waits for a group admin by
// the group's mode, and an admin can block a member or a GitHub account from
// being linked here at all. Nothing in this file calls add-collaborator or
// removes anyone: each write commits with its audit row and then asks for a
// sync, which grants and revokes as it always has.
//
// A request names the GitHub id it was made for. The sync wants a member only
// while that id is the one the member links, so no approval reaches another
// account; member-write-core.ts drops the request whenever the link changes.

import { auditIn, type AuditEntry } from '$lib/server/audit-core';
import { REFUSALS } from '$lib/server/github-link';
import type { RepoClient } from '$lib/server/github-app';
import { log } from '$lib/server/log';
import {
	GROUP_LOCK_SQL,
	githubBlockedIn,
	ownsMemberRow,
	unlinkBlockedIn,
	unmanagedSql,
	type Actor,
	type Client
} from '$lib/server/member-write-core';
import { query, withTransaction } from '$lib/server/postgres';
import {
	REPO_ACCESS,
	requestRepoSync,
	type RepoAccessConfig,
	type RepoAccessMode
} from '$lib/server/repo-access';

export const REQUEST_COOLDOWN_DAYS = 30;
export const REQUEST_MAX = 10;
const REQUEST_WINDOW_SECONDS = 60 * 60;
const REASON_MAX = 500;
const SYSTEM: Actor = { actorSubject: 'system:repo-access', actorEmail: null };
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const BLOCKED_SENTENCE = REFUSALS.blocked;

// Loaded on first use, like the client below: the edit page imports this
// module, and its loads never touch Redis or GitHub.
export async function requestRateLimited(memberId: string): Promise<boolean> {
	const { rateLimitKey, rateLimited } = await import('$lib/server/rate-limit');
	return rateLimited(
		rateLimitKey('repo-access-request', memberId),
		REQUEST_MAX,
		REQUEST_WINDOW_SECONDS
	);
}

type Group = { id: string; slug: string };
type Q = Pick<Client, 'query'>;

// Injected by tests; the routes take the defaults.
export type Deps = {
	cfg?: RepoAccessConfig | null;
	client?: RepoClient | null;
	sync?: (reason: string) => void;
	notify?: (n: RequestNotice) => Promise<void>;
};
export type RequestNotice = {
	repo: string;
	groupSlug: string;
	memberName: string;
	login: string;
	githubCreatedAt: string | null;
};

const configFor = (group: Group, deps: Deps) => {
	const cfg = deps.cfg === undefined ? REPO_ACCESS : deps.cfg;
	return cfg && cfg.group === group.slug ? cfg : null;
};
const syncOf = (deps: Deps) => deps.sync ?? requestRepoSync;
const clientOf = async (deps: Deps): Promise<RepoClient | null> =>
	deps.client === undefined
		? ((await import('$lib/server/repo-access')).repoAccessClient?.() ?? null)
		: deps.client;

function entry(
	group: Group,
	cfg: RepoAccessConfig,
	actor: Actor,
	action: string,
	meta: Record<string, unknown>,
	targetId: string | null = null
): AuditEntry {
	return {
		...actor,
		category: 'authz',
		action,
		groupId: group.id,
		groupSlug: group.slug,
		targetId,
		meta: { repo: cfg.repo, ...meta }
	};
}

// The admin's choice once one is made, the skin's until then.
async function modeIn(q: Q, groupId: string, cfg: RepoAccessConfig): Promise<RepoAccessMode> {
	const { rows } = await q.query<{ mode: RepoAccessMode }>(
		`SELECT mode FROM repo_access_mode WHERE group_id = $1`,
		[groupId]
	);
	return rows[0]?.mode ?? cfg.mode ?? 'confirmed';
}

// ---------------------------------------------------------------------------
// The member's side
// ---------------------------------------------------------------------------

export type AccessRequest = {
	state: 'requested' | 'approved' | 'denied';
	githubUserId: string;
	reason: string | null;
	decidedAt: string | null;
	// A denial's end: the member may request again from then on.
	retryAt: string | null;
};

const REQUEST_COLUMNS = `state, github_user_id::text AS github_user_id, reason,
	decided_at, decided_at + make_interval(days => ${REQUEST_COOLDOWN_DAYS}) AS retry_at,
	state = 'denied' AND decided_at + make_interval(days => ${REQUEST_COOLDOWN_DAYS}) > now() AS cooling`;

type RequestRow = {
	state: AccessRequest['state'];
	github_user_id: string;
	reason: string | null;
	decided_at: Date | null;
	retry_at: Date | null;
	cooling: boolean;
};

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

export async function accessRequestFor(memberId: string): Promise<AccessRequest | null> {
	const { rows } = await query<RequestRow>(
		`SELECT ${REQUEST_COLUMNS} FROM repo_access_request WHERE member_id = $1`,
		[memberId]
	);
	const r = rows[0];
	if (!r) return null;
	return {
		state: r.state,
		githubUserId: r.github_user_id,
		reason: r.reason,
		decidedAt: iso(r.decided_at),
		retryAt: r.state === 'denied' ? iso(r.retry_at) : null
	};
}

type Owner = { subject: string; email: string };
export type MemberRequestInput = { group: Group; memberId: string; owner: Owner; actor: Actor };

type LockedMember = {
	github_user_id: string | null;
	github_login: string | null;
	name: string | null;
};

async function lockOwn(c: Client, r: MemberRequestInput): Promise<LockedMember | null> {
	await c.query(GROUP_LOCK_SQL, [r.group.id]);
	const { rows } = await c.query<
		LockedMember & { ident_subject: string | null; email: string | null }
	>(
		`SELECT github_user_id::text AS github_user_id, github_login, name, ident_subject, email
		   FROM member WHERE group_id = $1 AND id = $2 AND status = 'active' FOR UPDATE`,
		[r.group.id, r.memberId]
	);
	const row = rows[0];
	if (!row || !ownsMemberRow({ identSubject: row.ident_subject, email: row.email }, r.owner))
		return null;
	return row;
}

export type RequestOutcome =
	| { kind: 'off' | 'not-yours' | 'not-linked' | 'blocked' }
	| { kind: 'cooldown'; retryAt: string }
	| { kind: 'exists'; state: 'requested' | 'approved' }
	| { kind: 'requested' | 'approved' };

export async function requestAccess(
	r: MemberRequestInput,
	deps: Deps = {}
): Promise<RequestOutcome> {
	const cfg = configFor(r.group, deps);
	if (!cfg) return { kind: 'off' };
	const { rows } = await query<{ id: string | null }>(
		`SELECT github_user_id::text AS id FROM member WHERE group_id = $1 AND id = $2`,
		[r.group.id, r.memberId]
	);
	const linkedId = rows[0]?.id ?? null;
	if (!linkedId) return { kind: 'not-linked' };

	// Read outside the transaction: no lock is held across a GitHub call. A
	// failed read still makes the request, and the admin page says "unknown".
	let createdAt: string | null = null;
	try {
		const client = await clientOf(deps);
		const p = client ? await client.profile(linkedId) : null;
		if (p && p.id === linkedId) createdAt = p.createdAt;
	} catch (e) {
		log.warn('repo-access.profile-unread', { memberId: r.memberId, error: e as Error });
	}

	const out = await withTransaction(
		async (c): Promise<RequestOutcome & { notice?: RequestNotice }> => {
			const m = await lockOwn(c, r);
			if (!m) return { kind: 'not-yours' };
			if (!m.github_user_id) return { kind: 'not-linked' };
			if (
				await githubBlockedIn(c, r.group.id, {
					memberId: r.memberId,
					githubUserId: m.github_user_id
				})
			)
				return { kind: 'blocked' };
			const { rows: existing } = await c.query<RequestRow>(
				`SELECT ${REQUEST_COLUMNS} FROM repo_access_request WHERE member_id = $1 FOR UPDATE`,
				[r.memberId]
			);
			const prior = existing[0];
			if (prior?.cooling) return { kind: 'cooldown', retryAt: iso(prior.retry_at)! };
			if (prior && prior.state !== 'denied' && prior.github_user_id === m.github_user_id)
				return { kind: 'exists', state: prior.state };

			const automatic = (await modeIn(c, r.group.id, cfg)) === 'automatic';
			const created = m.github_user_id === linkedId ? createdAt : null;
			await c.query(
				`INSERT INTO repo_access_request
			   (member_id, github_user_id, github_login, state, requested_at, decided_at, decided_by, reason, github_created_at)
			 VALUES ($1, $2, $7, $3, now(), CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN $5 END, NULL, $6)
			 ON CONFLICT (member_id) DO UPDATE SET
			   id = gen_random_uuid(),
			   github_user_id = EXCLUDED.github_user_id, github_login = EXCLUDED.github_login,
			   state = EXCLUDED.state,
			   requested_at = now(), decided_at = EXCLUDED.decided_at,
			   decided_by = EXCLUDED.decided_by, reason = NULL,
			   github_created_at = EXCLUDED.github_created_at`,
				[
					r.memberId,
					m.github_user_id,
					automatic ? 'approved' : 'requested',
					automatic,
					SYSTEM.actorSubject,
					created,
					m.github_login
				]
			);
			const who = { memberId: r.memberId, githubUserId: m.github_user_id, login: m.github_login };
			await auditIn(
				c,
				entry(
					r.group,
					cfg,
					r.actor,
					'repo-access.requested',
					{ ...who, githubCreatedAt: created },
					r.memberId
				)
			);
			if (automatic) {
				await auditIn(
					c,
					entry(
						r.group,
						cfg,
						SYSTEM,
						'repo-access.approved',
						{ ...who, mode: 'automatic' },
						r.memberId
					)
				);
				return { kind: 'approved' };
			}
			return {
				kind: 'requested',
				notice: {
					repo: cfg.repo,
					groupSlug: r.group.slug,
					memberName: m.name ?? '',
					login: m.github_login ?? '',
					githubCreatedAt: created
				}
			};
		}
	);

	if (out.kind === 'requested' || out.kind === 'approved') syncOf(deps)('repo-access-requested');
	if (out.notice) {
		await tellAdmins(deps, out.notice);
		return { kind: 'requested' };
	}
	return out;
}

// One email per request, best effort: a mail failure never fails the request.
async function tellAdmins(deps: Deps, n: RequestNotice): Promise<void> {
	try {
		if (deps.notify) return await deps.notify(n);
		const { sendRepoAccessRequestNotice } = await import('$lib/server/email');
		if (!(await sendRepoAccessRequestNotice(n)))
			log.warn('repo-access.request-unwatched', { repo: n.repo });
	} catch (e) {
		log.error('repo-access.request-notice-failed', { repo: n.repo, error: e as Error });
	}
}

// Cancel takes back a request still waiting; give up ends an approval, and
// the next sync revokes what it granted. Neither starts a cooldown.
export async function withdrawRequest(
	r: MemberRequestInput,
	which: 'cancel' | 'give-up',
	deps: Deps = {}
): Promise<'off' | 'not-yours' | 'none' | 'done'> {
	const cfg = configFor(r.group, deps);
	if (!cfg) return 'off';
	const state = which === 'cancel' ? 'requested' : 'approved';
	const out = await withTransaction(async (c) => {
		const m = await lockOwn(c, r);
		if (!m) return 'not-yours' as const;
		const { rows } = await c.query<{ github_user_id: string }>(
			`DELETE FROM repo_access_request WHERE member_id = $1 AND state = $2
			 RETURNING github_user_id::text AS github_user_id`,
			[r.memberId, state]
		);
		if (!rows[0]) return 'none' as const;
		const action = which === 'cancel' ? 'repo-access.request-canceled' : 'repo-access.given-up';
		await auditIn(
			c,
			entry(
				r.group,
				cfg,
				r.actor,
				action,
				{ memberId: r.memberId, githubUserId: rows[0].github_user_id, login: m.github_login },
				r.memberId
			)
		);
		return 'done' as const;
	});
	if (out === 'done' && which === 'give-up') syncOf(deps)('repo-access-given-up');
	return out;
}

// ---------------------------------------------------------------------------
// The admin's side
// ---------------------------------------------------------------------------

export type AdminInput = {
	group: Group;
	actor: Actor;
	// The admin's own identity, to mark a decision on their own request.
	user: Owner;
};

// The request an admin's form was rendered for: its incarnation and the
// GitHub id it names. A decision lands only on that request, so a cancel,
// relink or new request between page load and submit cannot retarget it.
export type DecisionBinding = { requestId: string; githubUserId: string };

type DecisionRow = {
	id: string;
	state: AccessRequest['state'];
	req_uid: string;
	member_uid: string | null;
	login: string | null;
	status: string;
	ident_subject: string | null;
	email: string | null;
};

async function lockRequest(c: Client, group: Group, memberId: string): Promise<DecisionRow | null> {
	await c.query(GROUP_LOCK_SQL, [group.id]);
	const { rows } = await c.query<DecisionRow>(
		`SELECT r.id, r.state, r.github_user_id::text AS req_uid, m.github_user_id::text AS member_uid,
		        m.github_login AS login, m.status, m.ident_subject, m.email
		   FROM repo_access_request r JOIN member m ON m.id = r.member_id
		  WHERE r.member_id = $1 AND m.group_id = $2
		    FOR UPDATE OF r`,
		[memberId, group.id]
	);
	return rows[0] ?? null;
}

const bound = (row: DecisionRow | null, b: DecisionBinding): row is DecisionRow =>
	!!row && row.id === b.requestId && row.req_uid === b.githubUserId;

export type DecisionOutcome = 'off' | 'gone' | 'relinked' | 'done';

// Approves a waiting request, or a denied one at any time. Only for the id the
// member still links: a denial made for another account approves nothing.
export async function approveAccess(
	a: AdminInput & { memberId: string } & DecisionBinding,
	deps: Deps = {}
): Promise<DecisionOutcome> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	const out = await withTransaction(async (c): Promise<DecisionOutcome> => {
		const row = await lockRequest(c, a.group, a.memberId);
		if (!bound(row, a) || row.state === 'approved' || row.status !== 'active') return 'gone';
		if (row.member_uid !== row.req_uid) return 'relinked';
		await c.query(
			`UPDATE repo_access_request
			    SET state = 'approved', decided_at = now(), decided_by = $2, reason = NULL
			  WHERE member_id = $1`,
			[a.memberId, a.actor.actorSubject]
		);
		const self = ownsMemberRow({ identSubject: row.ident_subject, email: row.email }, a.user);
		await auditIn(
			c,
			entry(
				a.group,
				cfg,
				a.actor,
				'repo-access.approved',
				{
					memberId: a.memberId,
					githubUserId: row.req_uid,
					login: row.login,
					previous: row.state,
					...(self ? { self: true } : {})
				},
				a.memberId
			)
		);
		return 'done';
	});
	if (out === 'done') syncOf(deps)('repo-access-approved');
	return out;
}

const cleanReason = (s: string | null | undefined) => {
	const t = (s ?? '').trim().slice(0, REASON_MAX);
	return t || null;
};

export async function denyAccess(
	a: AdminInput & { memberId: string; reason?: string | null } & DecisionBinding,
	deps: Deps = {}
): Promise<DecisionOutcome> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	const reason = cleanReason(a.reason);
	return withTransaction(async (c): Promise<DecisionOutcome> => {
		const row = await lockRequest(c, a.group, a.memberId);
		if (!bound(row, a) || row.state !== 'requested') return 'gone';
		await c.query(
			`UPDATE repo_access_request
			    SET state = 'denied', decided_at = now(), decided_by = $2, reason = $3
			  WHERE member_id = $1`,
			[a.memberId, a.actor.actorSubject, reason]
		);
		const self = ownsMemberRow({ identSubject: row.ident_subject, email: row.email }, a.user);
		await auditIn(
			c,
			entry(
				a.group,
				cfg,
				a.actor,
				'repo-access.denied',
				{
					memberId: a.memberId,
					githubUserId: row.req_uid,
					login: row.login,
					reason,
					...(self ? { self: true } : {})
				},
				a.memberId
			)
		);
		return 'done';
	});
}

// Ends one member's access without blocking them: the approval goes, the next
// sync revokes what it granted, and the member may request again at once.
//
// The form names the account its row showed and, when the row had one, the
// approval. With no approval shown it deletes nothing and only asks for a
// sync, so a grant left behind is revoked; an approval made since the page
// loaded is left alone. Access the sync could not prove it granted stays
// untouched: `unmanaged` tells the admin it has to be removed on GitHub.
export type RemoveOutcome = 'off' | 'gone' | 'done' | 'revoking' | 'unmanaged';

export async function removeAccess(
	a: AdminInput & { memberId: string; githubUserId: string; requestId: string | null },
	deps: Deps = {}
): Promise<RemoveOutcome> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	let deleted = false;
	const out = await withTransaction(async (c): Promise<RemoveOutcome> => {
		deleted = false;
		await c.query(GROUP_LOCK_SQL, [a.group.id]);
		const { rows: members } = await c.query<{ uid: string | null }>(
			`SELECT github_user_id::text AS uid FROM member
			  WHERE group_id = $1 AND id = $2 FOR UPDATE`,
			[a.group.id, a.memberId]
		);
		if (members[0]?.uid !== a.githubUserId) return 'gone';
		const row = await lockRequest(c, a.group, a.memberId);
		const shown = a.requestId ? { requestId: a.requestId, githubUserId: a.githubUserId } : null;
		// An approval goes only when it is the one the row showed; with none
		// shown, any request present now arrived after the page loaded.
		if (row?.state === 'approved' ? !shown || !bound(row, shown) : row && shown) return 'gone';
		if (row?.state === 'approved') {
			await c.query(`DELETE FROM repo_access_request WHERE member_id = $1`, [a.memberId]);
			deleted = true;
			await auditIn(
				c,
				entry(
					a.group,
					cfg,
					a.actor,
					'repo-access.removed',
					{ memberId: a.memberId, githubUserId: row.req_uid, login: row.login },
					a.memberId
				)
			);
		}
		const { rows: held } = await c.query<{ granted: boolean; unmanaged: boolean }>(
			`SELECT EXISTS (
			          SELECT 1 FROM repo_grant
			           WHERE github_user_id = $1::bigint AND lower(repo) = lower($2) AND revoked_at IS NULL
			        ) AS granted,
			        ${unmanagedSql('$3::uuid', '$1::bigint::text', '$2')} AS unmanaged`,
			[a.githubUserId, cfg.repo, a.group.id]
		);
		if (held[0].granted) return 'revoking';
		if (held[0].unmanaged) return 'unmanaged';
		return row ? 'done' : 'gone';
	});
	// Every committed approval deletion reconciles, unmanaged access included:
	// the sync decides what it owns, and it leaves unmanaged access alone.
	if (deleted || out === 'revoking' || out === 'done') syncOf(deps)('repo-access-removed');
	return out;
}

// confirmed -> automatic approves every waiting request with it; automatic ->
// confirmed changes no row, so only later requests wait. Neither removes
// anyone's access. Under the group lock a request also takes, so a request
// cannot read the old mode and land after the approvals.
export async function setMode(
	a: AdminInput & { mode: RepoAccessMode },
	deps: Deps = {}
): Promise<'off' | 'unchanged' | 'done'> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	const out = await withTransaction(async (c) => {
		await c.query(GROUP_LOCK_SQL, [a.group.id]);
		const from = await modeIn(c, a.group.id, cfg);
		if (from === a.mode) return 'unchanged' as const;
		await c.query(
			`INSERT INTO repo_access_mode (group_id, mode, changed_by, changed_at)
			 VALUES ($1, $2, $3, now())
			 ON CONFLICT (group_id) DO UPDATE
			   SET mode = EXCLUDED.mode, changed_by = EXCLUDED.changed_by, changed_at = now()`,
			[a.group.id, a.mode, a.actor.actorSubject ?? a.actor.actorEmail ?? 'unknown']
		);
		await auditIn(
			c,
			entry(a.group, cfg, a.actor, 'repo-access.mode-changed', { from, to: a.mode })
		);
		if (a.mode === 'automatic') {
			const { rows } = await c.query<{ member_id: string; uid: string; login: string | null }>(
				`UPDATE repo_access_request r
				    SET state = 'approved', decided_at = now(), decided_by = $2
				   FROM member m
				  WHERE m.id = r.member_id AND m.group_id = $1 AND r.state = 'requested'
				  RETURNING r.member_id, r.github_user_id::text AS uid, m.github_login AS login`,
				[a.group.id, SYSTEM.actorSubject]
			);
			for (const r of rows) {
				await auditIn(
					c,
					entry(
						a.group,
						cfg,
						SYSTEM,
						'repo-access.approved',
						{
							memberId: r.member_id,
							githubUserId: r.uid,
							login: r.login,
							modeChange: { from, to: a.mode }
						},
						r.member_id
					)
				);
			}
		}
		return 'done' as const;
	});
	if (out === 'done' && a.mode === 'automatic') syncOf(deps)('repo-access-mode');
	return out;
}

export type BlockTarget = { memberId: string } | { login: string };
export type BlockOutcome =
	'off' | 'bad-login' | 'unknown-login' | 'github' | 'no-member' | 'exists' | 'done';

// The block, the unlink of every member it matches, and the removal of their
// requests commit together; the sync that follows revokes what it granted.
export async function blockGithub(
	a: AdminInput & { target: BlockTarget; reason?: string | null },
	deps: Deps = {}
): Promise<BlockOutcome> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	const reason = cleanReason(a.reason);
	let account: { id: string; login: string } | null = null;
	if ('login' in a.target) {
		const login = a.target.login.trim().replace(/^@/, '');
		if (!LOGIN.test(login)) return 'bad-login';
		try {
			const client = await clientOf(deps);
			account = client ? await client.byLogin(login) : null;
		} catch (e) {
			log.warn('repo-access.block-lookup-failed', { error: e as Error });
			return 'github';
		}
		if (!account) return 'unknown-login';
	}
	const out = await withTransaction(async (c): Promise<BlockOutcome> => {
		await c.query(GROUP_LOCK_SQL, [a.group.id]);
		let login: string | null = account?.login ?? null;
		if ('memberId' in a.target) {
			const { rows } = await c.query<{ github_login: string | null }>(
				`SELECT github_login FROM member WHERE group_id = $1 AND id = $2`,
				[a.group.id, a.target.memberId]
			);
			if (!rows[0]) return 'no-member';
			login = rows[0].github_login;
		}
		const target = account
			? { githubUserId: account.id }
			: { memberId: (a.target as { memberId: string }).memberId };
		if (await githubBlockedIn(c, a.group.id, target)) return 'exists';
		const unlinked = await unlinkBlockedIn(c, {
			group: a.group,
			target,
			actor: a.actor,
			repo: cfg.repo
		});
		await c.query(
			`INSERT INTO github_block
			   (group_id, member_id, github_user_id, account_id, github_login, blocked_by, reason)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[
				a.group.id,
				'memberId' in target ? target.memberId : null,
				'githubUserId' in target ? target.githubUserId : null,
				account?.id ?? unlinked[0]?.githubUserId ?? null,
				login,
				a.actor.actorSubject ?? a.actor.actorEmail ?? 'unknown',
				reason
			]
		);
		await auditIn(
			c,
			entry(
				a.group,
				cfg,
				a.actor,
				'repo-access.blocked',
				{
					memberId: 'memberId' in target ? target.memberId : null,
					// A member block names the account the member linked when it was made.
					githubUserId:
						'githubUserId' in target ? target.githubUserId : (unlinked[0]?.githubUserId ?? null),
					login,
					reason,
					unlinked: unlinked.map((u) => ({ memberId: u.memberId, githubUserId: u.githubUserId }))
				},
				'memberId' in target ? target.memberId : null
			)
		);
		return 'done';
	});
	if (out === 'done') syncOf(deps)('repo-access-blocked');
	return out;
}

// Restores nothing: an unblocked member links and requests again.
export async function unblockGithub(
	a: AdminInput & { blockId: string },
	deps: Deps = {}
): Promise<'off' | 'gone' | 'done'> {
	const cfg = configFor(a.group, deps);
	if (!cfg) return 'off';
	return withTransaction(async (c) => {
		const { rows } = await c.query<{
			member_id: string | null;
			uid: string | null;
			github_login: string | null;
			reason: string | null;
		}>(
			`DELETE FROM github_block WHERE id = $1 AND group_id = $2
			 RETURNING member_id, coalesce(github_user_id, account_id)::text AS uid, github_login, reason`,
			[a.blockId, a.group.id]
		);
		const b = rows[0];
		if (!b) return 'gone' as const;
		await auditIn(
			c,
			entry(
				a.group,
				cfg,
				a.actor,
				'repo-access.unblocked',
				{
					memberId: b.member_id,
					githubUserId: b.uid,
					login: b.github_login,
					reason: b.reason
				},
				b.member_id
			)
		);
		return 'done' as const;
	});
}

// ---------------------------------------------------------------------------
// The admin page
// ---------------------------------------------------------------------------

export type PendingRequest = DecisionBinding & {
	memberId: string;
	ref: string;
	name: string;
	login: string | null;
	githubCreatedAt: string | null;
	requestedAt: string;
};
export type DeniedRequest = DecisionBinding & {
	memberId: string;
	ref: string;
	name: string;
	login: string | null;
	decidedAt: string | null;
	reason: string | null;
	// The member links another account now, so approving it would name an
	// account no admin looked at; they request again once the cooldown ends.
	relinked: boolean;
};
export type BlockRow = {
	id: string;
	memberId: string | null;
	memberName: string | null;
	githubUserId: string | null;
	login: string | null;
	reason: string | null;
	blockedBy: string;
	blockedAt: string;
};

export async function repoAccessAdminView(
	groupId: string,
	cfg: RepoAccessConfig
): Promise<{
	mode: RepoAccessMode;
	modeSetBy: string | null;
	requests: PendingRequest[];
	denied: DeniedRequest[];
	blocks: BlockRow[];
	// Every active member, for the block form.
	roster: { id: string; name: string }[];
}> {
	const [mode, requests, denied, blocks, roster] = await Promise.all([
		query<{ mode: RepoAccessMode; changed_by: string }>(
			`SELECT mode, changed_by FROM repo_access_mode WHERE group_id = $1`,
			[groupId]
		),
		query<{
			member_id: string;
			id: string;
			uid: string;
			ref: string;
			name: string;
			login: string | null;
			github_created_at: Date | null;
			requested_at: Date;
		}>(
			`SELECT r.member_id, r.id, r.github_user_id::text AS uid,
			        coalesce(m.username, m.id::text) AS ref, coalesce(m.name, '') AS name,
			        m.github_login AS login, r.github_created_at, r.requested_at
			   FROM repo_access_request r JOIN member m ON m.id = r.member_id
			  WHERE m.group_id = $1 AND m.status = 'active' AND r.state = 'requested'
			  ORDER BY r.requested_at, r.member_id`,
			[groupId]
		),
		query<{
			member_id: string;
			id: string;
			uid: string;
			ref: string;
			name: string;
			login: string | null;
			decided_at: Date | null;
			reason: string | null;
			relinked: boolean;
		}>(
			`SELECT r.member_id, r.id, r.github_user_id::text AS uid,
			        coalesce(m.username, m.id::text) AS ref, coalesce(m.name, '') AS name,
			        m.github_login AS login, r.decided_at, r.reason,
			        m.github_user_id IS DISTINCT FROM r.github_user_id AS relinked
			   FROM repo_access_request r JOIN member m ON m.id = r.member_id
			  WHERE m.group_id = $1 AND m.status = 'active' AND r.state = 'denied'
			  ORDER BY r.decided_at DESC, r.member_id`,
			[groupId]
		),
		query<{
			id: string;
			member_id: string | null;
			member_name: string | null;
			uid: string | null;
			github_login: string | null;
			reason: string | null;
			blocked_by: string;
			blocked_at: Date;
		}>(
			`SELECT b.id, b.member_id, m.name AS member_name, b.github_user_id::text AS uid,
			        b.github_login, b.reason, b.blocked_by, b.blocked_at
			   FROM github_block b LEFT JOIN member m ON m.id = b.member_id
			  WHERE b.group_id = $1 ORDER BY b.blocked_at DESC, b.id`,
			[groupId]
		),
		query<{ id: string; name: string }>(
			`SELECT id, coalesce(name, '') AS name FROM member
			  WHERE group_id = $1 AND status = 'active' ORDER BY lower(coalesce(name, '')), id`,
			[groupId]
		)
	]);
	return {
		mode: mode.rows[0]?.mode ?? cfg.mode ?? 'confirmed',
		modeSetBy: mode.rows[0]?.changed_by ?? null,
		requests: requests.rows.map((r) => ({
			memberId: r.member_id,
			requestId: r.id,
			githubUserId: r.uid,
			ref: r.ref,
			name: r.name,
			login: r.login,
			githubCreatedAt: iso(r.github_created_at),
			requestedAt: iso(r.requested_at)!
		})),
		denied: denied.rows.map((r) => ({
			memberId: r.member_id,
			requestId: r.id,
			githubUserId: r.uid,
			ref: r.ref,
			name: r.name,
			login: r.login,
			decidedAt: iso(r.decided_at),
			reason: r.reason,
			relinked: r.relinked
		})),
		blocks: blocks.rows.map((b) => ({
			id: b.id,
			memberId: b.member_id,
			memberName: b.member_name,
			githubUserId: b.uid,
			login: b.github_login,
			reason: b.reason,
			blockedBy: b.blocked_by,
			blockedAt: iso(b.blocked_at)!
		})),
		roster: roster.rows
	};
}
