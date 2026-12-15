import type pg from 'pg';
import { query } from '$lib/server/postgres';
import { isAdmin } from '$lib/server/admin';
import { log } from '$lib/server/log';
import { NEARBY_COLUMNS, nearbyFromRow, type NearbyRow, type NearbySettings } from '$lib/nearby';

export type Group = {
	id: string;
	slug: string;
	name: string;
	landingMd: string | null;
	status: string;
	showcaseEnabled: boolean;
	// Null means every opted-in member.
	showcaseMax: number | null;
	showcaseRandom: boolean;
} & NearbySettings;

export type ShowcaseSettings = Pick<Group, 'showcaseEnabled' | 'showcaseMax' | 'showcaseRandom'>;

type GroupRow = {
	id: string;
	slug: string;
	name: string;
	landing_md: string | null;
	status: string;
	showcase_enabled: boolean;
	showcase_max: number | null;
	showcase_random: boolean;
} & NearbyRow;

function mapGroup(r: GroupRow): Group {
	return {
		id: r.id,
		slug: r.slug,
		name: r.name,
		landingMd: r.landing_md,
		status: r.status,
		showcaseEnabled: r.showcase_enabled,
		showcaseMax: r.showcase_max,
		showcaseRandom: r.showcase_random,
		...nearbyFromRow(r)
	};
}

const GROUP_COLS = `id, slug, name, landing_md, status, showcase_enabled, showcase_max, showcase_random,
	${NEARBY_COLUMNS}`;
const IDENTITY_COLS = `id, slug, name, status`;

export type GroupIdentity = Pick<Group, 'id' | 'slug' | 'name' | 'status'>;

// `{ landing: false }` leaves landing_md out of the SELECT, for a caller that
// has to resolve the group before it knows whether the requester may read it.
export async function getGroupBySlug(slug: string): Promise<Group | null>;
export async function getGroupBySlug(
	slug: string,
	opts: { landing: false }
): Promise<GroupIdentity | null>;
export async function getGroupBySlug(
	slug: string,
	opts?: { landing: false }
): Promise<Group | GroupIdentity | null> {
	if (opts?.landing === false) {
		const { rows } = await query<Pick<GroupRow, 'id' | 'slug' | 'name' | 'status'>>(
			`SELECT ${IDENTITY_COLS} FROM "group" WHERE slug = $1 AND status = 'active'`,
			[slug]
		);
		const r = rows[0];
		return r ? { id: r.id, slug: r.slug, name: r.name, status: r.status } : null;
	}
	const { rows } = await query<GroupRow>(
		`SELECT ${GROUP_COLS} FROM "group" WHERE slug = $1 AND status = 'active'`,
		[slug]
	);
	return rows[0] ? mapGroup(rows[0]) : null;
}

export async function getGroupById(id: string): Promise<Group | null> {
	const { rows } = await query<GroupRow>(`SELECT ${GROUP_COLS} FROM "group" WHERE id = $1`, [id]);
	return rows[0] ? mapGroup(rows[0]) : null;
}

// Returns the text it replaced. The row lock taken by the subquery means a
// concurrent save cannot slip between the read and the write, so the caller's
// audit row names the version this save actually overwrote.
export async function updateLandingMd(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	md: string
): Promise<string | null> {
	const { rows } = await db.query<{ previous: string | null }>(
		`UPDATE "group" g SET landing_md = $2, updated_at = now()
		   FROM (SELECT landing_md FROM "group" WHERE id = $1 FOR UPDATE) old
		  WHERE g.id = $1
		RETURNING old.landing_md AS previous`,
		[groupId, md]
	);
	return rows[0]?.previous ?? null;
}

// Returns the settings it replaced, read under the same row lock as
// updateLandingMd takes. updated_at moves only when a value did, so a save
// that changes nothing leaves the row as it was.
export async function updateShowcaseSettings(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	next: ShowcaseSettings
): Promise<ShowcaseSettings | null> {
	const { rows } = await db.query<{
		showcase_enabled: boolean;
		showcase_max: number | null;
		showcase_random: boolean;
	}>(
		`UPDATE "group" g
		    SET showcase_enabled = $2, showcase_max = $3, showcase_random = $4,
		        updated_at = CASE
		          WHEN (old.showcase_enabled, old.showcase_max, old.showcase_random)
		               IS DISTINCT FROM ($2::boolean, $3::integer, $4::boolean)
		          THEN now() ELSE g.updated_at END
		   FROM (SELECT showcase_enabled, showcase_max, showcase_random
		           FROM "group" WHERE id = $1 FOR UPDATE) old
		  WHERE g.id = $1
		RETURNING old.showcase_enabled, old.showcase_max, old.showcase_random`,
		[groupId, next.showcaseEnabled, next.showcaseMax, next.showcaseRandom]
	);
	const r = rows[0];
	return r
		? {
				showcaseEnabled: r.showcase_enabled,
				showcaseMax: r.showcase_max,
				showcaseRandom: r.showcase_random
			}
		: null;
}

// Writes the eight nearby columns and nothing else, updated_at included,
// returning the values it replaced, read under the row lock
// updateShowcaseSettings takes for the same reason.
export async function updateNearbySettings(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	next: NearbySettings
): Promise<NearbySettings | null> {
	const { rows } = await db.query<NearbyRow>(
		`UPDATE "group" g
		    SET nearby_enabled = $2, nearby_scaled = $3, nearby_km = $4,
		        nearby_tier1_pop = $5, nearby_tier1_km = $6,
		        nearby_tier2_pop = $7, nearby_tier2_km = $8, nearby_tier3_km = $9
		   FROM (SELECT ${NEARBY_COLUMNS} FROM "group" WHERE id = $1 FOR UPDATE) old
		  WHERE g.id = $1
		RETURNING ${NEARBY_COLUMNS.replace(/nearby_/g, 'old.nearby_')}`,
		[
			groupId,
			next.nearbyEnabled,
			next.nearbyScaled,
			next.nearbyKm,
			next.nearbyTier1Pop,
			next.nearbyTier1Km,
			next.nearbyTier2Pop,
			next.nearbyTier2Km,
			next.nearbyTier3Km
		]
	);
	return rows[0] ? nearbyFromRow(rows[0]) : null;
}

// A moderator works the membership request queue and reads the directory; an
// admin does everything. The group_admin CHECK constraint holds the column to
// these two values.
export type GroupRole = 'admin' | 'moderator';

export function isGroupRole(value: unknown): value is GroupRole {
	return value === 'admin' || value === 'moderator';
}

// A global superadmin (ADMIN_SUBJECTS) is an admin of every group; anyone else
// holds whatever role this group's group_admin row names. The env check comes
// first and does no I/O, so the break-glass account still gets in with
// Postgres down. A failed lookup answers no role: the group layout calls this
// on every signed-in page, and a throw there is a 500 for the whole site.
export async function groupRole(
	groupId: string,
	subject: string | null | undefined
): Promise<GroupRole | null> {
	if (!subject) return null;
	if (isAdmin(subject)) return 'admin';
	try {
		const { rows } = await query<{ role: string }>(
			`SELECT role FROM group_admin WHERE group_id = $1 AND ident_subject = $2`,
			[groupId, subject]
		);
		const role = rows[0]?.role;
		return isGroupRole(role) ? role : null;
	} catch (e) {
		log.warn('group-admin.lookup-failed', { groupId, error: e as Error });
		return null;
	}
}

// groupRole's answer narrowed to admin, on the same terms: no I/O for
// ADMIN_SUBJECTS, and a failed lookup answers false.
export async function isGroupAdmin(
	groupId: string,
	subject: string | null | undefined
): Promise<boolean> {
	if (!subject) return false;
	if (isAdmin(subject)) return true;
	try {
		const { rows } = await query<{ one: number }>(
			`SELECT 1 AS one FROM group_admin WHERE group_id = $1 AND ident_subject = $2 AND role = 'admin'`,
			[groupId, subject]
		);
		return rows.length > 0;
	} catch (e) {
		log.warn('group-admin.lookup-failed', { groupId, error: e as Error });
		return false;
	}
}

// The session-shaped forms, for a caller holding `locals.user`.
export async function resolveGroupAdmin(
	group: Pick<Group, 'id'>,
	user: { subject: string } | null | undefined
): Promise<boolean> {
	return isGroupAdmin(group.id, user?.subject);
}

export async function resolveGroupRole(
	group: Pick<Group, 'id'>,
	user: { subject: string } | null | undefined
): Promise<GroupRole | null> {
	return groupRole(group.id, user?.subject);
}

export type GroupAdminGrant = {
	subject: string;
	email: string | null;
	role: GroupRole;
	createdAt: string;
};

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The subject a magic-link session for this address carries (magic-link.ts
// lowercases before minting), so a grant matches the person once they sign
// in. Null when the input is not an address.
export function adminSubjectFor(email: string): string | null {
	const addr = email.trim().toLowerCase();
	return EMAIL_SHAPE.test(addr) ? `email:${addr}` : null;
}

export async function listGroupAdmins(groupId: string): Promise<GroupAdminGrant[]> {
	const { rows } = await query<{
		ident_subject: string;
		email: string | null;
		role: GroupRole;
		created_at: Date;
	}>(
		`SELECT ident_subject, email, role, created_at FROM group_admin
		  WHERE group_id = $1 ORDER BY created_at, ident_subject`,
		[groupId]
	);
	return rows.map((r) => ({
		subject: r.ident_subject,
		email: r.email,
		role: r.role,
		createdAt: new Date(r.created_at).toISOString()
	}));
}

// Call first inside any transaction that changes a group's admin list. The row
// lock queues concurrent changes to one group behind each other, and the actor
// is re-checked after it because the request's guard ran before the lock: two
// admins revoking each other would otherwise both pass it and leave neither.
// False when the group is gone or the actor no longer holds admin; a
// moderator row does not pass.
export async function lockAdminChange(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	actorSubject: string
): Promise<boolean> {
	const group = await db.query(`SELECT 1 AS one FROM "group" WHERE id = $1 FOR NO KEY UPDATE`, [
		groupId
	]);
	if (group.rows.length === 0) return false;
	if (isAdmin(actorSubject)) return true;
	const held = await db.query(
		`SELECT 1 AS one FROM group_admin WHERE group_id = $1 AND ident_subject = $2 AND role = 'admin'`,
		[groupId, actorSubject]
	);
	return held.rows.length > 0;
}

// True when a row was added; false when the subject already held a grant, in
// which case its role is left as it was (changeGroupAdminRole changes it).
export async function grantGroupAdmin(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	subject: string,
	email: string,
	role: GroupRole = 'admin'
): Promise<boolean> {
	const { rowCount } = await db.query(
		`INSERT INTO group_admin (group_id, ident_subject, email, role) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (group_id, ident_subject) DO NOTHING`,
		[groupId, subject, email, role]
	);
	return (rowCount ?? 0) > 0;
}

// The grant as it was before the change, or null when the subject holds no
// grant here. A change to the role it already holds writes nothing and comes
// back with `from` equal to the requested role.
export async function changeGroupAdminRole(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	subject: string,
	role: GroupRole
): Promise<{ subject: string; email: string | null; from: GroupRole } | null> {
	const { rows } = await db.query<{ ident_subject: string; email: string | null; from: GroupRole }>(
		`UPDATE group_admin g SET role = $3
		   FROM (SELECT role FROM group_admin
		          WHERE group_id = $1 AND ident_subject = $2 FOR UPDATE) old
		  WHERE g.group_id = $1 AND g.ident_subject = $2
		RETURNING g.ident_subject, g.email, old.role AS "from"`,
		[groupId, subject, role]
	);
	const r = rows[0];
	return r ? { subject: r.ident_subject, email: r.email, from: r.from } : null;
}

// The grant as it stands, read under the caller's transaction so a check made
// on it holds until the change commits.
export async function findGroupAdminGrant(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	subject: string
): Promise<{ subject: string; email: string | null; role: GroupRole } | null> {
	const { rows } = await db.query<{ ident_subject: string; email: string | null; role: GroupRole }>(
		`SELECT ident_subject, email, role FROM group_admin
		  WHERE group_id = $1 AND ident_subject = $2 FOR UPDATE`,
		[groupId, subject]
	);
	const r = rows[0];
	return r ? { subject: r.ident_subject, email: r.email, role: r.role } : null;
}

// The address a grant names: its email column, or the address inside an
// `email:` subject for a row written before the column was filled.
export function grantEmail(grant: { subject: string; email: string | null }): string | null {
	if (grant.email) return grant.email;
	return grant.subject.startsWith('email:') ? grant.subject.slice('email:'.length) : null;
}

// The removed row, or null when there was none to remove.
export async function revokeGroupAdmin(
	db: Pick<pg.PoolClient, 'query'>,
	groupId: string,
	subject: string
): Promise<{ subject: string; email: string | null; role: GroupRole } | null> {
	const { rows } = await db.query<{ ident_subject: string; email: string | null; role: GroupRole }>(
		`DELETE FROM group_admin WHERE group_id = $1 AND ident_subject = $2
		 RETURNING ident_subject, email, role`,
		[groupId, subject]
	);
	return rows[0]
		? { subject: rows[0].ident_subject, email: rows[0].email, role: rows[0].role }
		: null;
}
