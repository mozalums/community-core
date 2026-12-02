import { error, json } from '@sveltejs/kit';
import { getGroupBySlug, resolveGroupAdmin, type Group } from '$lib/server/groups';
import { getMemberById, canEditMember, type Member } from '$lib/server/members';
import {
	putAvatar,
	deleteAvatar,
	avatarIdForOrCreate,
	ACCEPTED_TYPES,
	MAX_AVATAR_BYTES
} from '$lib/server/avatars';
import { normalizeAvatar } from '$lib/server/avatar-image';
import { updateMember } from '$lib/server/member-write';
import { actorOf, auditIn } from '$lib/server/audit-core';
import {
	GROUP_LOCK_SQL,
	IDENTITY_CLAIM_LOCK_SQL,
	type Client
} from '$lib/server/member-write-core';
import { isAdmin } from '$lib/server/admin';
import { query, withTransaction } from '$lib/server/postgres';
import { optionalFieldByRole } from '$lib/server/field-schema';
import { checkProfileUrl } from '$lib/server/profile-url';
import { log } from '$lib/server/log';
import { isUuid } from '$lib/group-nav';
import type { RequestHandler } from './$types';

// The photo's URL is a member field like any other, written through the same
// transaction as a profile save, so a CSV export carries it. The row's public
// id never changes, so replacing a photo leaves the URL correct without a
// second write. A skin with no avatar-role field has no such column to carry:
// the photo is stored and served all the same, and nothing is written to the
// member row.
const AVATAR_KEY = optionalFieldByRole('avatar')?.key;

// Own-profile-or-admin gate, mirroring the edit page's resolveEditable, with
// one narrowing. A photo is keyed by address, not by membership, so it is the
// same picture in every group the address belongs to. A group admin may change
// it only while that group is the only one showing it; past that, only the
// person or a superadmin may, or an admin who imported a stranger's address
// could replace the photo another community shows for them.
async function editableMember(
	params: { slug: string; id: string },
	locals: App.Locals
): Promise<{ group: Group; member: Member; admin: boolean }> {
	const group = await getGroupBySlug(params.slug);
	if (!group) throw error(404, 'No such community');
	const member = await getMemberById(group.id, params.id);
	if (!member) throw error(404, 'No such member');
	const admin = await resolveGroupAdmin(group, locals.user ?? null);
	// A username can be guessed where a uuid cannot. Reached by name, a profile
	// the caller may not edit answers the same 404 as a name nobody holds, so these
	// routes cannot tell a signed-in stranger which names belong to members.
	if (!canEditMember(member, locals.user, admin)) {
		if (!isUuid(params.id)) throw error(404, 'No such member');
		throw error(403, 'You can only edit your own profile');
	}
	await refuseSharedPhoto(query, group, member, locals.user);
	return { group, member, admin };
}

const SHARED_PHOTO = 'This photo is shown in another community, so only its owner can change it';

type Ask = (text: string, values: unknown[]) => Promise<{ rowCount: number | null }>;

async function refuseSharedPhoto(
	ask: Ask,
	group: Group,
	member: Member,
	user: App.Locals['user']
): Promise<void> {
	if (canEditMember(member, user, false) || isAdmin(user?.subject)) return;
	const { rowCount } = await ask(
		'SELECT 1 FROM member WHERE email = $1 AND group_id <> $2 LIMIT 1',
		[member.email, group.id]
	);
	if (rowCount) throw error(403, SHARED_PHOTO);
}

// The check above answers early, before an upload is read; this one is the
// answer the write acts on. The group lock keeps the row from being purged,
// and the identity lock, held exclusively, keeps any row anywhere from taking
// this address (migration 21's triggers hold it shared on every insert and
// address change) until the photo change commits. Asked without them, a
// membership in another group could commit between the question and the
// write. Both locks in the order every other writer takes them.
async function guardWrite(
	db: Client,
	group: Group,
	member: Member,
	user: App.Locals['user']
): Promise<void> {
	await db.query(GROUP_LOCK_SQL, [group.id]);
	await db.query(IDENTITY_CLAIM_LOCK_SQL);
	const { rowCount } = await db.query(
		'SELECT 1 FROM member WHERE group_id = $1 AND id = $2 AND email = $3',
		[group.id, member.id, member.email]
	);
	if (!rowCount) throw error(404, 'No such member');
	await refuseSharedPhoto((t, v) => db.query(t, v), group, member, user);
}

// The photo write, its audit row and (where the skin has the field) the URL on
// the member row commit together, behind guardWrite on the same transaction.
// The audit row is the only trail a skin with no avatar-role field has, and a
// write that outlived a failed audit insert would leave none.
function commitAvatar(
	group: Group,
	member: Member,
	admin: boolean,
	user: App.Locals['user'],
	action: 'member.avatar-replaced' | 'member.avatar-removed',
	value: string,
	write: (db: Client) => Promise<unknown>
): Promise<unknown> {
	const also = async (client: Client) => {
		await guardWrite(client, group, member, user);
		await write(client);
		await auditIn(client, {
			...actorOf(user),
			category: 'data',
			action,
			groupId: group.id,
			groupSlug: group.slug,
			targetEmail: member.email,
			targetSubject: member.identSubject,
			targetId: member.id
		});
	};
	if (!AVATAR_KEY) return withTransaction(also);
	return updateMember(
		group,
		member.id,
		{ [AVATAR_KEY]: value },
		actorOf(user),
		{ admin },
		{ allow: [AVATAR_KEY], also }
	);
}

export const POST: RequestHandler = async ({ params, locals, request, url }) => {
	const { group, member, admin } = await editableMember(params, locals);

	const form = await request.formData();
	const file = form.get('photo');
	if (!(file instanceof File)) return json({ error: 'No file uploaded.' }, { status: 400 });
	if (!ACCEPTED_TYPES.includes(file.type)) {
		return json({ error: 'Use a JPEG, PNG, or WebP image.' }, { status: 400 });
	}
	if (file.size > MAX_AVATAR_BYTES) {
		return json({ error: 'Image must be 2 MB or smaller.' }, { status: 400 });
	}
	// The recorded address passes the same check as a typed one, so a site
	// served over plain http is refused here, before the bytes are stored
	// under a URL the member row would then refuse.
	const recorded = AVATAR_KEY ? checkProfileUrl(`${url.origin}/avatar/x`) : null;
	if (recorded && !recorded.ok) {
		log.error('avatar.origin-refused', { memberId: member.id, origin: url.origin });
		return json(
			{ error: `This site's address ${recorded.reason}, so a photo cannot be recorded.` },
			{ status: 500 }
		);
	}
	const bytes = Buffer.from(await file.arrayBuffer());
	if (bytes.length > MAX_AVATAR_BYTES) {
		return json({ error: 'Image must be 2 MB or smaller.' }, { status: 400 });
	}

	const image = await normalizeAvatar(bytes, file.type, MAX_AVATAR_BYTES);
	if (!image.ok) {
		log.warn('avatar.refused', { memberId: member.id, bytes: bytes.length, type: file.type });
		return json({ error: image.error }, { status: 400 });
	}

	// The id exists before the transaction so the URL can be written in it.
	// putAvatar keeps a row's public_id, so the upload lands under this one; the
	// check turns a future change to that into a rolled-back request rather than
	// a member row pointing at nothing. A rolled-back upload leaves only the
	// empty row a page view would have created for this address anyway.
	const avatarId = await avatarIdForOrCreate(member.email);
	await commitAvatar(
		group,
		member,
		admin,
		locals.user,
		'member.avatar-replaced',
		`${url.origin}/avatar/${avatarId}`,
		async (db) => {
			const stored = await putAvatar(member.email, image.bytes, image.contentType, db);
			if (stored !== avatarId) throw new Error('avatar public id moved during upload');
		}
	);
	log.info('avatar.uploaded', {
		memberId: member.id,
		bytes: image.bytes.length,
		type: image.contentType
	});
	return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	const { group, member, admin } = await editableMember(params, locals);
	await commitAvatar(group, member, admin, locals.user, 'member.avatar-removed', '', (db) =>
		deleteAvatar(member.email, db)
	);
	log.info('avatar.removed', { memberId: member.id });
	return json({ ok: true });
};
