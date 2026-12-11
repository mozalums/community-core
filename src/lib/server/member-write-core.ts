// Every write to a member row: update, create, soft-remove, hard-purge, and
// the bulk import's insert, update and removal.
// Pure: no SvelteKit or $env imports, so a script or an import job can run it
// over its own client. member-write.ts binds it to the app's pool.
//
// Concurrency. A member is addressed by its immutable uuid, never by a position
// in some other store, so nothing between reading and writing can make the
// write land on a different person. Each mutation is one transaction that
// takes a transaction-scoped advisory lock keyed on the group (so it orders
// against a concurrent bulk import of the same group), then reads the row once
// under FOR UPDATE, computes the change in JS against that locked row, and
// writes it with one statement. The affiliation checkboxes are ordinary fields
// in the same patch and go out in that same UPDATE, so there is no second write
// path to skew against. The cross-member race the sheet integration had (a
// row number read, then a row inserted, then a write to the old number) cannot
// recur here because no row number exists to go stale. The audit row is
// written on the same client before COMMIT, so a mutation and its record
// commit together or neither does.

import type pg from 'pg';
import { auditIn, diffFields, type AuditEntry } from './audit-core';
import {
	DEFAULT_FIELD_SCHEMA,
	fieldsFor,
	isChecked,
	isFormWritable,
	ownValue,
	promotedKeys,
	splitData,
	type FieldDef
} from './field-schema';
import { checkProfileUrl } from './profile-url';
import {
	checkLinks,
	isLinkList,
	linksText,
	offeredSites,
	storedLinks,
	type LinkEntry
} from '../links';

export type Client = Pick<pg.ClientBase, 'query'>;
export type Actor = Pick<AuditEntry, 'actorSubject' | 'actorEmail'>;
export type GroupRef = { id: string; slug: string };
// A links field takes its entries as a list; every other field one value.
export type Patch = Record<string, string | boolean | LinkEntry[]>;

// Admin rights over the group, resolved by the caller from the session. The
// member's own authority is not taken from the caller: it is decided here,
// from the locked row.
export type Authority = { admin: boolean };

export class MemberWriteError extends Error {
	constructor(
		readonly status: 400 | 403 | 404 | 409 | 429,
		message: string,
		// The field the refusal is about, so a form can show it beside that control.
		readonly field?: string
	) {
		super(message);
		this.name = 'MemberWriteError';
	}
}

// hashtextextended folds the group id into the bigint pg_advisory_xact_lock
// takes. The prefix keeps this key apart from any other lock keyed on a group.
// An import of a group must take this same statement to order against saves.
export const GROUP_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('member-write:' || $1::text, 0))`;

export const SELECT_FOR_UPDATE_SQL = `SELECT email::text AS email, ident_subject, data, private_data, name, city,
	        place_id
	   FROM member
	  WHERE group_id = $1 AND id = $2 AND status = 'active'
	  FOR UPDATE`;

export const UPDATE_SQL = `UPDATE member
	    SET data = $3::jsonb, private_data = $4::jsonb, name = $5, city = $6
	  WHERE group_id = $1 AND id = $2`;

export const UPDATE_PLACE_SQL = `UPDATE member SET place_id = $3 WHERE group_id = $1 AND id = $2`;

type LockedRow = {
	email: string;
	ident_subject: string | null;
	data: Record<string, unknown> | null;
	private_data: Record<string, unknown> | null;
	name: string | null;
	city: string | null;
	place_id?: number | null;
};

type Typed = 'name' | 'city';

// A stored value as text: a links list in its `site:handle` form, any other
// value as String() spells it.
const asText = (v: unknown) => (v == null ? '' : String(v));
// Audit text for a changed value, which may be a links list.
const auditText = (v: unknown) => (isLinkList(v) ? linksText(v) : asText(v));

// ---------------------------------------------------------------------------
// Pure steps
// ---------------------------------------------------------------------------

export type ValidateOptions = {
	// Which writer this is. 'form' refuses fields no profile form may write
	// (email, the photo URL, retired and x.* columns); 'system' does not, and
	// is what approval and the avatar route use.
	writer: 'form' | 'system';
	// Whether the caller may write private fields: a group admin, or the member.
	mayWritePrivate: boolean;
	// Fields a 'form' writer may still set although no form shows them.
	allow?: readonly string[];
	schema?: readonly FieldDef[];
	// The member's stored values, which a links field's save reads to keep
	// entries for sites the skin no longer offers.
	current?: Record<string, unknown>;
};

// Every key is checked, never skipped. A key the schema does not know is an
// error rather than a silent drop, because a dropped key is how a renamed
// column used to make a field vanish with nobody told. Returns the patch to
// write, which differs from the input only where a URL was given its scheme.
export function validatePatch(patch: Patch, opts: ValidateOptions): Patch {
	const defs = fieldsFor(Object.keys(patch), opts.schema ?? DEFAULT_FIELD_SCHEMA);
	const byKey = new Map(defs.map((f) => [f.key, f]));
	const out: Patch = Object.assign(Object.create(null), patch);
	for (const [key, value] of Object.entries(patch)) {
		const f = byKey.get(key);
		if (!f) throw new MemberWriteError(400, `unknown field "${key}"`);
		if (opts.writer === 'form' && !isFormWritable(f) && !opts.allow?.includes(key)) {
			throw new MemberWriteError(400, `field "${key}" cannot be edited`);
		}
		if (
			(f.type === 'checkbox') !== (typeof value === 'boolean') ||
			(f.type === 'links') !== Array.isArray(value)
		) {
			throw new MemberWriteError(400, `field "${key}" has the wrong type`);
		}
		if (f.visibility === 'private' && !opts.mayWritePrivate) {
			throw new MemberWriteError(403, `only an admin or the member may change "${key}"`);
		}
		if (Array.isArray(value)) {
			// The browser cannot express "at least one row" for every way a
			// row is removed, so a profile form's empty answer is refused here.
			if (f.required && opts.writer === 'form' && value.length === 0) {
				throw new MemberWriteError(400, `${f.label}: add at least one link`, key);
			}
			const sites = offeredSites(f);
			// The form shows only the sites the skin offers, so a stored entry
			// for any other site is carried through the save as it is stored.
			const kept = storedLinks(opts.current && ownValue(opts.current, key)).filter(
				(e) => !sites.some((s) => s.id === e.site)
			);
			const omitted = kept.filter((e) => !value.some((v) => v.site === e.site));
			const c = checkLinks([...value, ...omitted], sites, kept);
			if (!c.ok) throw new MemberWriteError(400, c.message, key);
			out[key] = c.entries;
			continue;
		}
		if (f.type === 'url' && typeof value === 'string' && value.trim()) {
			const c = checkProfileUrl(value);
			if (!c.ok) throw new MemberWriteError(400, `${f.label} ${c.reason}`, key);
			out[key] = c.url;
		}
	}
	return out;
}

// The patch folded into the member's current values. Empty text removes the
// key, as no stored value is ever empty. A checkbox is stored "TRUE"/"FALSE",
// the encoding every reader already accepts, and one that reads the same as
// its current value (an absent box reads unticked) is not a change, so a save
// that touched nothing rewrites nothing. A key in `exact` compares stored
// bytes rather than trimmed text: its patch value is already normalized (a
// checked URL), and a stored copy that only trims to it, such as one led by a
// no-break space, does not resolve to the same place and must be replaced.
export function computeDelta(
	current: Record<string, unknown>,
	patch: Patch,
	exact: ReadonlySet<string> = new Set()
): { next: Record<string, unknown>; changed: string[] } {
	const next: Record<string, unknown> = { ...current };
	const changed: string[] = [];
	for (const [key, value] of Object.entries(patch)) {
		if (Array.isArray(value)) {
			const had = storedLinks(ownValue(next, key));
			if (JSON.stringify(had) === JSON.stringify(value)) continue;
			if (value.length) next[key] = value;
			else delete next[key];
			changed.push(key);
			continue;
		}
		const was = asText(ownValue(next, key));
		if (typeof value === 'boolean') {
			if (isChecked(was) === value) continue;
			next[key] = value ? 'TRUE' : 'FALSE';
		} else {
			const v = value.trim();
			if ((exact.has(key) ? was : was.trim()) === v) continue;
			if (v) next[key] = v;
			else delete next[key];
		}
		changed.push(key);
	}
	return { next, changed };
}

// A whole record in stored form, for a row that has no current values to
// compare against: every checkbox is stored, ticked or not, so the row says
// what was answered.
export function encodeValues(values: Patch): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(values)) {
		if (typeof value === 'boolean') out[key] = value ? 'TRUE' : 'FALSE';
		else if (Array.isArray(value)) {
			if (value.length) out[key] = value;
		} else if (value.trim()) out[key] = value.trim();
	}
	return out;
}

// The typed columns, each joined from the fields naming it. `name` is never a
// value of its own, so there is nothing to edit apart from its fields. It
// stays an ordinary column rather than a generated one: a generated column
// would hardwire key names into the table, and each skin picks its own. A column is rebuilt only when this write changed one of its
// fields; otherwise it keeps what it holds, which may predate the parts (a
// sheet row that carried one "Full Name"), and an edit to Bio must not
// rewrite a name.
export function deriveColumns(
	next: Record<string, unknown>,
	changed: readonly string[],
	prev: Partial<Record<Typed, string | null>> = {},
	schema: readonly FieldDef[] = DEFAULT_FIELD_SCHEMA
): Record<Typed, string | null> {
	const touched = new Set(changed);
	const sources: Record<Typed, string[]> = {
		name: promotedKeys('name', schema),
		city: promotedKeys('city', schema)
	};
	const out = {} as Record<Typed, string | null>;
	for (const c of ['name', 'city'] as const) {
		const keys = sources[c];
		out[c] = keys.some((k) => touched.has(k))
			? keys
					.map((k) => asText(ownValue(next, k)).trim())
					.filter(Boolean)
					.join(' ') || null
			: (prev[c] ?? null);
	}
	return out;
}

// Before/after for the changed keys, with every non-members field (private,
// or an unmapped x.* column) reduced to set/empty unless the operator turned
// on AUDIT_RECORD_PRIVATE_VALUES.
export function auditDiff(
	changed: readonly string[],
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	recordPrivateValues: boolean,
	schema: readonly FieldDef[] = DEFAULT_FIELD_SCHEMA
) {
	const shared = new Set(schema.filter((f) => f.visibility === 'members').map((f) => f.key));
	const text = (d: Record<string, unknown>) =>
		Object.fromEntries(changed.map((k) => [k, auditText(ownValue(d, k))]));
	return diffFields(
		changed.map((k) => ({ name: k, private: !shared.has(k) })),
		text(before),
		text(after),
		recordPrivateValues
	);
}

export function isSelf(row: Pick<LockedRow, 'email' | 'ident_subject'>, actor: Actor): boolean {
	if (row.ident_subject && actor.actorSubject && row.ident_subject === actor.actorSubject) {
		return true;
	}
	return !!(
		actor.actorEmail &&
		row.email &&
		actor.actorEmail.toLowerCase() === row.email.toLowerCase()
	);
}

// ---------------------------------------------------------------------------
// Transactional mutations. Each runs on the caller's client, inside the
// caller's transaction.
// ---------------------------------------------------------------------------

type Common = {
	group: GroupRef;
	actor: Actor;
	recordPrivateValues: boolean;
};

export type UpdateInput = Common & {
	memberId: string;
	patch: Patch;
	authority: Authority;
	writer: 'form' | 'system';
	allow?: readonly string[];
	// The member's place (geo_place.id), already checked to exist, or null to
	// unlink. Absent leaves member.place_id as it is.
	placeId?: number | null;
};

// Returns the number of fields changed, the place counting as one; 0 writes
// nothing and audits nothing.
export async function updateMemberIn(client: Client, u: UpdateInput): Promise<number> {
	await client.query(GROUP_LOCK_SQL, [u.group.id]);
	const { rows } = await client.query<LockedRow>(SELECT_FOR_UPDATE_SQL, [u.group.id, u.memberId]);
	const row = rows[0];
	if (!row) throw new MemberWriteError(404, 'this profile no longer exists');

	const current = { ...(row.private_data ?? {}), ...(row.data ?? {}) };
	const patch = validatePatch(u.patch, {
		writer: u.writer,
		allow: u.allow,
		mayWritePrivate: u.authority.admin || isSelf(row, u.actor),
		current
	});

	// Only URL and place keys the caller submitted take part. An omitted one
	// keeps both stored copies, even where they disagree, because nothing this
	// write was given says which is right; fieldsFor returns the whole schema,
	// so the own-key test is what keeps an avatar write from rebuilding a
	// website.
	const submitted = fieldsFor(Object.keys(patch), DEFAULT_FIELD_SCHEMA).filter((f) =>
		Object.hasOwn(patch, f.key)
	);
	const urlKeys = submitted.filter((f) => f.type === 'url').map((f) => f.key);
	const settleKeys = [
		...urlKeys,
		...submitted.filter((f) => f.options === 'places').map((f) => f.key)
	];
	const exact = new Set(urlKeys.filter((k) => String(patch[k]).trim() !== ''));
	const { next, changed } = computeDelta(current, patch, exact);
	// A typed column copied from a submitted URL or place field is rebuilt
	// when its stored bytes differ from what the submission leaves, even when
	// the JSON already matched: a checked value replaces a legacy spelling, and
	// an explicit clear empties a column whose JSON source was already gone
	// (a member saved before the skin had a field for the column).
	const rebuilt = deriveColumns(next, settleKeys, row);
	for (const c of ['name', 'city'] as const) {
		if (rebuilt[c] === (row[c] ?? null)) continue;
		for (const k of promotedKeys(c, DEFAULT_FIELD_SCHEMA)) {
			if (settleKeys.includes(k) && !changed.includes(k)) changed.push(k);
		}
	}
	const placeBefore = row.place_id ?? null;
	const placeMoved = u.placeId !== undefined && u.placeId !== placeBefore;
	if (!changed.length && !placeMoved) return 0;

	if (changed.length) {
		const typed = deriveColumns(next, changed, row);
		const stored = splitData(next);
		await client.query(UPDATE_SQL, [
			u.group.id,
			u.memberId,
			JSON.stringify(stored.data),
			JSON.stringify(stored.privateData),
			typed.name,
			typed.city
		]);
	}
	if (placeMoved) await client.query(UPDATE_PLACE_SQL, [u.group.id, u.memberId, u.placeId]);
	const diff = auditDiff(changed, current, next, u.recordPrivateValues);
	await auditIn(client, {
		...u.actor,
		category: 'data',
		action: 'member.updated',
		groupId: u.group.id,
		groupSlug: u.group.slug,
		targetEmail: row.email,
		targetSubject: row.ident_subject,
		targetId: u.memberId,
		before: diff.before,
		after: diff.after,
		meta: {
			...(diff.redacted.length ? { redacted: diff.redacted } : {}),
			...(placeMoved
				? { place: placeAudit(placeBefore, u.placeId ?? null, u.recordPrivateValues) }
				: {})
		}
	});
	return changed.length + (placeMoved ? 1 : 0);
}

// A GeoNames id names a town as exactly as its text does, so it is recorded
// under the place field's visibility, reduced to set/empty by the same
// diffFields auditDiff reduces the text with.
function placeAudit(before: number | null, after: number | null, recordPrivateValues: boolean) {
	const field = DEFAULT_FIELD_SCHEMA.find((f) => f.options === 'places');
	if (field?.visibility === 'members' || recordPrivateValues) return { before, after };
	const id = (v: number | null) => ({ place: v === null ? '' : String(v) });
	const d = diffFields([{ name: 'place', private: true }], id(before), id(after), false);
	return { before: d.before.place, after: d.after.place };
}

export type CreateInput = Common & {
	email: string;
	values: Patch;
	meta?: Record<string, unknown>;
};

// An address that is already an active member keeps its profile and gets null
// back; a removed one is reactivated with these values.
export async function createMemberIn(client: Client, c: CreateInput): Promise<string | null> {
	await client.query(GROUP_LOCK_SQL, [c.group.id]);
	const values = validatePatch(c.values, { writer: 'system', mayWritePrivate: true });
	const next = encodeValues(values);
	const changed = Object.keys(next);
	const typed = deriveColumns(next, changed);
	const stored = splitData(next);
	const { rows } = await client.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, city, data, private_data, status)
		 VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'active')
		 ON CONFLICT (group_id, email) DO UPDATE SET
		   name = EXCLUDED.name,
		   city = EXCLUDED.city,
		   data = EXCLUDED.data,
		   private_data = EXCLUDED.private_data,
		   status = 'active'
		 WHERE member.status <> 'active'
		 RETURNING id`,
		[
			c.group.id,
			c.email,
			typed.name,
			typed.city,
			JSON.stringify(stored.data),
			JSON.stringify(stored.privateData)
		]
	);
	const id = rows[0]?.id ?? null;
	if (!id) return null;
	const diff = auditDiff(changed, {}, next, c.recordPrivateValues);
	await auditIn(client, {
		...c.actor,
		category: 'membership',
		action: 'member.created',
		groupId: c.group.id,
		groupSlug: c.group.slug,
		targetEmail: c.email,
		targetId: id,
		after: diff.after,
		meta: { ...(c.meta ?? {}), ...(diff.redacted.length ? { redacted: diff.redacted } : {}) }
	});
	return id;
}

export type RemoveInput = { group: GroupRef; actor: Actor; memberId: string };

// The row stays, with status 'removed', so every reader that filters on
// 'active' stops seeing it and approval can reactivate it. False when no
// active member matched.
export async function softRemoveMemberIn(client: Client, r: RemoveInput): Promise<boolean> {
	await client.query(GROUP_LOCK_SQL, [r.group.id]);
	const { rows } = await client.query<LockedRow>(SELECT_FOR_UPDATE_SQL, [r.group.id, r.memberId]);
	const row = rows[0];
	if (!row) return false;
	await client.query(`UPDATE member SET status = 'removed' WHERE group_id = $1 AND id = $2`, [
		r.group.id,
		r.memberId
	]);
	await auditIn(client, {
		...r.actor,
		category: 'membership',
		action: 'member.removed',
		groupId: r.group.id,
		groupSlug: r.group.slug,
		targetEmail: row.email,
		targetSubject: row.ident_subject,
		targetId: r.memberId
	});
	return true;
}

export type BindInput = {
	groupId: string;
	memberId: string;
	email: string;
	subject: string;
	actor: Actor;
};

// First login: ties the OIDC subject to a member matched by email. The
// `ident_subject IS NULL` predicate makes the bind happen once. A concurrent
// login that bound first leaves this one with rowCount 0, nothing changed and
// nothing audited. True when this call bound it.
export async function bindSubjectIn(client: Client, b: BindInput): Promise<boolean> {
	await client.query(GROUP_LOCK_SQL, [b.groupId]);
	const { rowCount } = await client.query(
		`UPDATE member SET ident_subject = $1
		  WHERE group_id = $2 AND id = $3 AND ident_subject IS NULL`,
		[b.subject, b.groupId, b.memberId]
	);
	if (rowCount !== 1) return false;
	await auditIn(client, {
		...b.actor,
		category: 'authz',
		action: 'member.identity-bound',
		groupId: b.groupId,
		targetEmail: b.email,
		targetSubject: b.subject,
		targetId: b.memberId
	});
	return true;
}

// ---------------------------------------------------------------------------
// Bulk import. The import takes the group lock once, as the first statement of
// its transaction, then writes many rows under it; taking it per row would
// order nothing more. The writes below ask for the GroupLock that lockGroupIn
// returns rather than a bare client, so none of them can run on a transaction
// that skipped the lock. Values arrive already projected: the import decides
// bags and typed columns from the file's JSON kinds, which deriveColumns'
// text conversion does not preserve.
// ---------------------------------------------------------------------------

declare const heldLock: unique symbol;
export type GroupLock = {
	readonly [heldLock]: true;
	readonly client: Client;
	readonly groupId: string;
};

export async function lockGroupIn(client: Client, groupId: string): Promise<GroupLock> {
	await client.query(GROUP_LOCK_SQL, [groupId]);
	return { client, groupId } as GroupLock;
}

function lockedFor(lock: GroupLock, groupId: string): Client {
	if (lock.groupId !== groupId) {
		throw new Error(`holding the lock for group ${lock.groupId}, not ${groupId}`);
	}
	return lock.client;
}

export type ImportedRow = {
	data: Record<string, unknown>;
	privateData: Record<string, unknown>;
	name: string | null;
	city: string | null;
	// The place the row's city resolved to, or null for none. Absent on an
	// update leaves member.place_id as it is.
	placeId?: number | null;
};

// No ON CONFLICT: the import's diff matched every stored address, removed ones
// included, so a conflict here means the roster moved under the lock and the
// transaction should fail.
export async function importInsertIn(
	lock: GroupLock,
	groupId: string,
	email: string,
	row: ImportedRow
): Promise<string> {
	const { rows } = await lockedFor(lock, groupId).query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, city, data, private_data, status, place_id)
		 VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'active', $7)
		 RETURNING id`,
		[
			groupId,
			email,
			row.name,
			row.city,
			JSON.stringify(row.data),
			JSON.stringify(row.privateData),
			row.placeId ?? null
		]
	);
	return rows[0].id;
}

// `status` null keeps the row's status.
export async function importUpdateIn(
	lock: GroupLock,
	groupId: string,
	memberId: string,
	row: ImportedRow,
	status: string | null
): Promise<void> {
	await lockedFor(lock, groupId).query(
		`UPDATE member
		    SET data = $3::jsonb, private_data = $4::jsonb, name = $5, city = $6,
		        status = coalesce($7, status)
		  WHERE group_id = $1 AND id = $2`,
		[
			groupId,
			memberId,
			JSON.stringify(row.data),
			JSON.stringify(row.privateData),
			row.name,
			row.city,
			status
		]
	);
	if (row.placeId !== undefined) {
		await lockedFor(lock, groupId).query(UPDATE_PLACE_SQL, [groupId, memberId, row.placeId]);
	}
}

// Removal by set difference: every active member whose address is not among
// `keep`, plus those named in `remove`. It names the addresses it keeps rather
// than a time it started, so there is no run state to leave half-finished.
export async function importRemoveIn(
	lock: GroupLock,
	groupId: string,
	keep: readonly string[],
	remove: readonly string[]
): Promise<{ id: string; email: string }[]> {
	const { rows } = await lockedFor(lock, groupId).query<{ id: string; email: string }>(
		`UPDATE member SET status = 'removed'
		  WHERE group_id = $1 AND status = 'active'
		    AND (email <> ALL ($2::citext[]) OR email = ANY ($3::citext[]))
		  RETURNING id, email::text AS email`,
		[groupId, keep, remove]
	);
	return rows;
}

// Deletes the row outright; member_star rows naming it cascade. The audit row
// has no foreign key to member, so the record of the deletion outlives it.
// False when no row matched (a concurrent purge won), which writes nothing.
export async function hardPurgeMemberIn(client: Client, r: RemoveInput): Promise<boolean> {
	await client.query(GROUP_LOCK_SQL, [r.group.id]);
	const { rows } = await client.query<{ email: string; ident_subject: string | null }>(
		`DELETE FROM member WHERE group_id = $1 AND id = $2
		 RETURNING email::text AS email, ident_subject`,
		[r.group.id, r.memberId]
	);
	const row = rows[0];
	if (!row) return false;
	await auditIn(client, {
		...r.actor,
		category: 'membership',
		action: 'member.deleted',
		groupId: r.group.id,
		groupSlug: r.group.slug,
		targetEmail: row.email,
		targetSubject: row.ident_subject,
		targetId: r.memberId
	});
	return true;
}

// The sign-in address change (email-change-core.ts) moves one person's rows in
// several groups at once. Group locks first and in id order, then the rows, so
// it orders against saves and imports the way they order against each other,
// and two moves cannot deadlock. Then the identity lock, exclusively: every
// write that claims an address holds it shared (migration 21's triggers), so
// from here until commit no row anywhere can take or join an address. Anything
// that acts on "this address is in no other group" holds it the same way, from
// before it asks until it commits.
export const IDENTITY_CLAIM_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('identity-claim', 0))`;
export async function lockMembersIn(
	client: Client,
	memberIds: readonly string[]
): Promise<{ id: string; group_id: string; email: string }[]> {
	const { rows: groups } = await client.query<{ group_id: string }>(
		`SELECT DISTINCT group_id FROM member WHERE id = ANY($1::uuid[]) ORDER BY group_id`,
		[memberIds]
	);
	for (const g of groups) await client.query(GROUP_LOCK_SQL, [g.group_id]);
	await client.query(IDENTITY_CLAIM_LOCK_SQL);
	const { rows } = await client.query<{ id: string; group_id: string; email: string }>(
		`SELECT id, group_id, email::text AS email FROM member
		  WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
		[memberIds]
	);
	return rows;
}

// Audited by the caller, which records one change per group with both addresses.
// Returns the rows' new identity_epoch, one value for the whole account.
export async function setAddressIn(
	client: Client,
	memberIds: readonly string[],
	email: string,
	subject: string
): Promise<string> {
	const { rows } = await client.query<{ epoch: string }>(
		`SELECT nextval('member_identity_epoch_seq')::text AS epoch`
	);
	await client.query(
		`UPDATE member SET email = $2, ident_subject = $3, identity_epoch = $4
		  WHERE id = ANY($1::uuid[])`,
		[memberIds, email, subject, rows[0].epoch]
	);
	return rows[0].epoch;
}

const usernameTaken = (field: string) => new MemberWriteError(409, 'that username is taken', field);

// How many given-up names one member keeps reserved. A rename past it frees the
// oldest, so scripted renames cannot park names without bound.
export const MAX_RETIRED_USERNAMES = 3;

// Frees every retired name past MAX_RETIRED_USERNAMES, newest kept, for one
// member or (memberId null) for everyone. Ties on retired_at break by name, so
// which name goes is stable. The caller holds the member-write lock of every
// group it touches.
export async function releaseRetiredPastCapIn(
	client: Client,
	memberId: string | null
): Promise<{ group_id: string; member_id: string; username: string }[]> {
	const { rows } = await client.query<{ group_id: string; member_id: string; username: string }>(
		`DELETE FROM member_username_retired r
		  USING (SELECT group_id, username,
		                row_number() OVER (PARTITION BY group_id, member_id
		                                   ORDER BY retired_at DESC, username DESC) AS n
		           FROM member_username_retired
		          WHERE $1::uuid IS NULL OR member_id = $1::uuid) x
		  WHERE r.group_id = x.group_id AND r.username = x.username AND x.n > $2
		  RETURNING r.group_id, r.member_id, r.username::text AS username`,
		[memberId, MAX_RETIRED_USERNAMES]
	);
	return rows;
}

// Set, change or clear a member's username on the caller's transaction. `next`
// has already passed checkUsername (usernames.ts), or is null to clear. Every
// write to either table takes the group's member-write lock first, which is what
// keeps a name from being one member's current and another's retired; the lock
// is per transaction, so a caller already holding it takes it again for free.
// An empty value clears it and retires the old name. Returns whether anything
// changed.
export async function setUsernameIn(
	client: Client,
	u: { group: GroupRef; memberId: string; next: string | null; field: string; actor: Actor }
): Promise<boolean> {
	const next = u.next;
	await client.query(GROUP_LOCK_SQL, [u.group.id]);
	const { rows } = await client.query<{
		username: string | null;
		email: string;
		subject: string | null;
	}>(
		`SELECT username::text AS username, email::text AS email, ident_subject AS subject
		   FROM member WHERE group_id = $1 AND id = $2 AND status = 'active' FOR UPDATE`,
		[u.group.id, u.memberId]
	);
	const row = rows[0];
	if (!row) throw new MemberWriteError(404, 'this profile no longer exists');
	const old = row.username;
	if (next === old) return false;

	if (next) {
		const held = await client.query(
			`SELECT 1 FROM member_username_retired
			  WHERE group_id = $1 AND username = $2 AND member_id <> $3`,
			[u.group.id, next, u.memberId]
		);
		if (held.rows.length) throw usernameTaken(u.field);
	}
	try {
		await client.query(`UPDATE member SET username = $3 WHERE group_id = $1 AND id = $2`, [
			u.group.id,
			u.memberId,
			next
		]);
	} catch (e) {
		if ((e as { code?: string }).code === '23505') throw usernameTaken(u.field);
		throw e;
	}
	if (next) {
		await client.query(
			`DELETE FROM member_username_retired
			  WHERE group_id = $1 AND username = $2 AND member_id = $3`,
			[u.group.id, next, u.memberId]
		);
	}
	if (old) {
		await client.query(
			`INSERT INTO member_username_retired (group_id, username, member_id)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (group_id, username) DO UPDATE SET retired_at = now()
			  WHERE member_username_retired.member_id = EXCLUDED.member_id`,
			[u.group.id, old, u.memberId]
		);
	}
	const freed = await releaseRetiredPastCapIn(client, u.memberId);
	await auditIn(client, {
		...u.actor,
		category: 'data',
		action: 'member.updated',
		groupId: u.group.id,
		groupSlug: u.group.slug,
		targetEmail: row.email,
		targetSubject: row.subject,
		targetId: u.memberId,
		before: { username: old },
		after: { username: next },
		meta: freed.length ? { releasedUsernames: freed.map((r) => r.username) } : {}
	});
	return true;
}

// The one rule for "this row is the signed-in member's own": its bound subject,
// or its address compared case-insensitively. members.ts canEditMember applies
// it to a row read earlier; the GitHub writes below apply it under the lock.
export function ownsMemberRow(
	row: { identSubject: string | null; email: string | null },
	user: { subject: string; email: string } | null | undefined
): boolean {
	if (!user) return false;
	if (row.identSubject && row.identSubject === user.subject) return true;
	return !!(row.email && user.email && row.email.toLowerCase() === user.email.toLowerCase());
}

// The GitHub account a member proved is theirs (github-link.ts). Under the
// group lock, so a link cannot land on a row a purge or an import holds. The
// audit rows carry the login and nothing GitHub issued.
//
// Ownership is decided again here, on the locked row, because the caller's
// check ran before the GitHub round trip: an email change or revert can move
// the row to another identity in between, and a check taken before the lock
// has the same gap.
// `repo` names the repository in the audit row of a repo access request the
// link change drops (repo-access-requests.ts).
export type GithubLinkInput = {
	group: GroupRef;
	memberId: string;
	owner: { subject: string; email: string };
	actor: Actor;
	repo?: string | null;
};

async function lockOwnedRow(
	client: Client,
	r: GithubLinkInput
): Promise<{ github_login: string | null; github_user_id: string | null } | 'not-yours'> {
	await client.query(GROUP_LOCK_SQL, [r.group.id]);
	const { rows } = await client.query<{
		github_login: string | null;
		github_user_id: string | null;
		ident_subject: string | null;
		email: string | null;
	}>(
		`SELECT github_login, github_user_id::text AS github_user_id, ident_subject, email FROM member
		  WHERE group_id = $1 AND id = $2 AND status = 'active' FOR UPDATE`,
		[r.group.id, r.memberId]
	);
	const row = rows[0];
	if (!row || !ownsMemberRow({ identSubject: row.ident_subject, email: row.email }, r.owner)) {
		return 'not-yours';
	}
	return row;
}

// A block on the member or on the account refuses the link. Checked here,
// under the group lock a block also takes, because the route's own check ran
// before the GitHub round trip and a block can land during it.
export async function githubBlockedIn(
	client: Client,
	groupId: string,
	target: { memberId?: string | null; githubUserId?: string | null }
): Promise<boolean> {
	const { rows } = await client.query(
		`SELECT 1 FROM github_block
		  WHERE group_id = $1 AND (member_id = $2::uuid OR github_user_id = $3::bigint) LIMIT 1`,
		[groupId, target.memberId ?? null, target.githubUserId ?? null]
	);
	return rows.length > 0;
}

// Access GitHub still shows for an account the sync no longer owns. Each of
// these audits records the sync dropping its grant while leaving the access in
// place: it never proved the invite was its own (grant-unconfirmed), GitHub
// answered an invite with an existing collaborator (invite-hit-collaborator),
// or the collaborator became an org member or gained a role above triage
// (revoke-skipped). A later invite or revoke for the same id ends that state,
// so the latest of these events decides. Used with no live grant for the id.
const OWNERSHIP_EXITS = [
	'repo-access.grant-unconfirmed',
	'repo-access.invite-hit-collaborator',
	'repo-access.revoke-skipped'
];
export const unmanagedSql = (groupId: string, githubUserId: string, repo: string) => `coalesce((
	  SELECT a.action IN (${OWNERSHIP_EXITS.map((x) => `'${x}'`).join(', ')}) FROM audit_event a
	   WHERE a.group_id = ${groupId} AND a.meta->>'githubUserId' = ${githubUserId}
	     AND lower(a.meta->>'repo') = lower(${repo})
	     AND a.action IN (${[...OWNERSHIP_EXITS, 'repo-access.invited', 'repo-access.revoked']
					.map((x) => `'${x}'`)
					.join(', ')})
	   ORDER BY a.id DESC LIMIT 1
	), false)`;

// A repo access request is for one GitHub id. A link change drops it, so an
// approval never applies to another account; a denial stays, so its cooldown
// holds whichever account the member links next.
//
// The audit row names the request's own account: the login it was made under,
// or, for a request stored without one, `was` (the link the member held before
// this change) when that link is the request's id. Never the account linked
// afterward, which is not the one the request named.
async function dropRequestIn(
	client: Client,
	r: Pick<GithubLinkInput, 'group' | 'memberId' | 'actor' | 'repo'>,
	reason: 'github-disconnected' | 'github-reconnected' | 'blocked',
	keep: { githubUserId: string } | null,
	was: { githubUserId: string | null; login: string | null }
): Promise<void> {
	const { rows } = await client.query<{
		github_user_id: string;
		github_login: string | null;
		state: string;
	}>(
		`DELETE FROM repo_access_request
		  WHERE member_id = $1 AND (state <> 'denied' OR $3::boolean)
		    AND ($2::bigint IS NULL OR github_user_id <> $2::bigint)
		  RETURNING github_user_id::text AS github_user_id, github_login, state`,
		[r.memberId, keep?.githubUserId ?? null, reason === 'blocked']
	);
	for (const row of rows) {
		await auditIn(client, {
			...r.actor,
			category: 'authz',
			action: 'repo-access.request-dropped',
			groupId: r.group.id,
			groupSlug: r.group.slug,
			targetId: r.memberId,
			meta: {
				repo: r.repo ?? null,
				memberId: r.memberId,
				githubUserId: row.github_user_id,
				login: row.github_login ?? (row.github_user_id === was.githubUserId ? was.login : null),
				state: row.state,
				reason
			}
		});
	}
}

export async function linkGithubIn(
	client: Client,
	r: GithubLinkInput & { account: { id: string; login: string } }
): Promise<'linked' | 'taken' | 'not-yours' | 'blocked'> {
	const row = await lockOwnedRow(client, r);
	if (row === 'not-yours') return row;
	if (
		await githubBlockedIn(client, r.group.id, { memberId: r.memberId, githubUserId: r.account.id })
	)
		return 'blocked';
	const taken = await client.query(
		`SELECT 1 FROM member WHERE group_id = $1 AND github_user_id = $2 AND id <> $3`,
		[r.group.id, r.account.id, r.memberId]
	);
	if (taken.rowCount) return 'taken';
	const before = row.github_login;
	await client.query(
		`UPDATE member SET github_user_id = $3, github_login = $4 WHERE group_id = $1 AND id = $2`,
		[r.group.id, r.memberId, r.account.id, r.account.login]
	);
	await auditIn(client, {
		...r.actor,
		category: 'authz',
		action: before === null ? 'member.github-connected' : 'member.github-reconnected',
		groupId: r.group.id,
		groupSlug: r.group.slug,
		targetId: r.memberId,
		before: before === null ? null : { githubLogin: before },
		after: { githubLogin: r.account.login }
	});
	await dropRequestIn(
		client,
		r,
		'github-reconnected',
		{ githubUserId: r.account.id },
		{ githubUserId: row.github_user_id, login: before }
	);
	return 'linked';
}

export async function unlinkGithubIn(
	client: Client,
	r: GithubLinkInput
): Promise<boolean | 'not-yours'> {
	const row = await lockOwnedRow(client, r);
	if (row === 'not-yours') return row;
	if (row.github_login === null) return false;
	await client.query(
		`UPDATE member SET github_user_id = NULL, github_login = NULL WHERE group_id = $1 AND id = $2`,
		[r.group.id, r.memberId]
	);
	await auditIn(client, {
		...r.actor,
		category: 'authz',
		action: 'member.github-disconnected',
		groupId: r.group.id,
		groupSlug: r.group.slug,
		targetId: r.memberId,
		before: { githubLogin: row.github_login },
		after: null
	});
	await dropRequestIn(client, r, 'github-disconnected', null, {
		githubUserId: row.github_user_id,
		login: row.github_login
	});
	return true;
}

// A block's unlink: every member of the group the block matches loses its
// link and its repo access request, denial included, as a disconnect would
// leave them. Runs inside the block's transaction, which holds the group lock.
export async function unlinkBlockedIn(
	client: Client,
	r: {
		group: GroupRef;
		target: { memberId: string } | { githubUserId: string };
		actor: Actor;
		repo: string | null;
	}
): Promise<{ memberId: string; githubUserId: string | null; login: string | null }[]> {
	const byMember = 'memberId' in r.target;
	const { rows } = await client.query<{
		id: string;
		github_user_id: string | null;
		github_login: string | null;
	}>(
		`SELECT id, github_user_id::text AS github_user_id, github_login FROM member
		  WHERE group_id = $1 AND ${byMember ? 'id = $2::uuid' : 'github_user_id = $2::bigint'}
		  FOR UPDATE`,
		[r.group.id, 'memberId' in r.target ? r.target.memberId : r.target.githubUserId]
	);
	for (const m of rows) {
		if (m.github_user_id !== null) {
			await client.query(
				`UPDATE member SET github_user_id = NULL, github_login = NULL WHERE group_id = $1 AND id = $2`,
				[r.group.id, m.id]
			);
			await auditIn(client, {
				...r.actor,
				category: 'authz',
				action: 'member.github-disconnected',
				groupId: r.group.id,
				groupSlug: r.group.slug,
				targetId: m.id,
				before: { githubLogin: m.github_login },
				after: null,
				meta: { reason: 'blocked' }
			});
		}
		await dropRequestIn(
			client,
			{ group: r.group, memberId: m.id, actor: r.actor, repo: r.repo },
			'blocked',
			null,
			{ githubUserId: m.github_user_id, login: m.github_login }
		);
	}
	return rows.map((m) => ({
		memberId: m.id,
		githubUserId: m.github_user_id,
		login: m.github_login
	}));
}

// The logins GitHub currently reports for linked ids, as the repo-access sync
// reads them. The id is the identity and stays; only its display name follows
// a rename. Not audited: GitHub changed the name, nobody here did.
export async function refreshGithubLoginsIn(
	client: Client,
	users: readonly { id: string; login: string }[]
): Promise<void> {
	if (!users.length) return;
	await client.query(
		`UPDATE member m SET github_login = u.login
		   FROM unnest($1::bigint[], $2::text[]) AS u(id, login)
		  WHERE m.github_user_id = u.id AND m.github_login IS DISTINCT FROM u.login`,
		[users.map((u) => u.id), users.map((u) => u.login)]
	);
}
