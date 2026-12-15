import { fail } from '@sveltejs/kit';
import {
	listGroupAdmins,
	grantGroupAdmin,
	revokeGroupAdmin,
	changeGroupAdminRole,
	adminSubjectFor,
	lockAdminChange,
	findGroupAdminGrant,
	grantEmail,
	isGroupRole,
	type GroupRole
} from '$lib/server/groups';
import { isAdmin } from '$lib/server/admin';
import { resolveMember } from '$lib/server/members';
import { requireGroupAdmin } from '$lib/server/route-guards';
import { withTransaction } from '$lib/server/postgres';
import { auditIn, actorOf } from '$lib/server/audit';
import { log } from '$lib/server/log';
import type { Actions, PageServerLoad } from './$types';

// Who administers this group.
// Every admin load and action checks the grant for itself. The admin layout's
// gate does not stop a leaf-only `__data.json` request, which runs this load
// and none of its ancestors, and on a full request SvelteKit still serializes
// this load's data beside the layout's 403.
// Actions need it too: layout loads do not run on a form dispatch.
export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	const admins = await Promise.all(
		(await listGroupAdmins(group.id)).map(async (a) => ({
			...a,
			global: isAdmin(a.subject),
			member: !!(await resolveMember(group.id, grantEmail(a), a.subject, { bind: false })).member
		}))
	);
	return { admins, self: locals.user?.subject ?? null };
};

// Every community role is held by an active member of the group; ADMIN_SUBJECTS
// is how the operator runs the site without being one. The lookup never binds:
// a grant must not attach a subject to somebody's member row.
async function isActiveMember(
	db: Parameters<typeof lockAdminChange>[0],
	groupId: string,
	email: string | null,
	subject: string
): Promise<boolean> {
	return !!(await resolveMember(groupId, email, subject, { bind: false, db })).member;
}

const notMember = (who: string) =>
	`${who} is not an active member of this group. Admins and moderators must be members; add them to the roster first.`;

// Refusing your own revoke means the last admin of a group cannot remove
// themselves by mistake; ADMIN_SUBJECTS stays the way back in regardless.
const SELF_REVOKE_REFUSED =
	'You cannot revoke your own admin access. Ask another admin to do it, so the group is never left without one.';
// A demotion to moderator strands the group the same way a revoke would.
const SELF_DEMOTE_REFUSED =
	'You cannot change your own role. Ask another admin to do it, so the group is never left without one.';
const NO_LONGER_ADMIN =
	'You no longer hold admin access to this group, so the change was not made. Another admin changed it first.';

const ROLE_NAME: Record<GroupRole, string> = { admin: 'an admin', moderator: 'a moderator' };

// An absent role is a grant from a form that predates the choice: admin, the
// only grant there was.
function roleFrom(form: FormData): GroupRole | null {
	const raw = form.get('role');
	if (raw === null) return 'admin';
	const role = String(raw).trim();
	return isGroupRole(role) ? role : null;
}

export const actions: Actions = {
	grant: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const email = String(form.get('email') ?? '')
			.trim()
			.toLowerCase();
		const subject = adminSubjectFor(email);
		if (!subject) return fail(400, { error: 'Enter an email address.' });
		const role = roleFrom(form);
		if (!role) return fail(400, { error: 'Choose admin or moderator.' });
		try {
			const added = await withTransaction(async (client) => {
				if (!(await lockAdminChange(client, group.id, locals.user?.subject ?? ''))) return null;
				if (!(await isActiveMember(client, group.id, email, subject))) {
					return 'not-member' as const;
				}
				const added = await grantGroupAdmin(client, group.id, subject, email, role);
				if (added) {
					await auditIn(client, {
						...actorOf(locals.user),
						category: 'authz',
						action: 'group-admin.granted',
						groupId: group.id,
						groupSlug: group.slug,
						targetEmail: email,
						targetSubject: subject,
						meta: { role }
					});
				}
				return added;
			});
			if (added === null) return fail(403, { error: NO_LONGER_ADMIN });
			if (added === 'not-member') return fail(400, { error: notMember(email) });
			log.info('admin.access.granted', { groupId: group.id, added, role });
			return {
				message: added
					? `${email} is now ${ROLE_NAME[role]}.`
					: `${email} was already an admin or moderator of this group. Change the role in the list below.`
			};
		} catch (e) {
			log.error('admin.access.grant-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Grant failed — see server logs.' });
		}
	},

	setRole: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const subject = String(form.get('subject') ?? '').trim();
		if (!subject) return fail(400, { error: 'Missing grant to change.' });
		const role = String(form.get('role') ?? '').trim();
		if (!isGroupRole(role)) return fail(400, { error: 'Choose admin or moderator.' });
		if (role !== 'admin' && subject.toLowerCase() === (locals.user?.subject ?? '').toLowerCase()) {
			return fail(400, { error: SELF_DEMOTE_REFUSED });
		}
		try {
			const outcome = await withTransaction(async (client) => {
				if (!(await lockAdminChange(client, group.id, locals.user?.subject ?? ''))) {
					return { refused: true as const };
				}
				const grant = await findGroupAdminGrant(client, group.id, subject);
				if (grant && !(await isActiveMember(client, group.id, grantEmail(grant), grant.subject))) {
					return {
						refused: false as const,
						notMember: grantEmail(grant) ?? grant.subject,
						changed: null
					};
				}
				const changed = await changeGroupAdminRole(client, group.id, subject, role);
				if (changed && changed.from !== role) {
					await auditIn(client, {
						...actorOf(locals.user),
						category: 'authz',
						action: 'group-admin.role-changed',
						groupId: group.id,
						groupSlug: group.slug,
						targetEmail: changed.email,
						targetSubject: changed.subject,
						before: { role: changed.from },
						after: { role },
						meta: { role, from: changed.from }
					});
				}
				return { refused: false as const, notMember: null, changed };
			});
			if (outcome.refused) return fail(403, { error: NO_LONGER_ADMIN });
			if (outcome.notMember) return fail(400, { error: notMember(outcome.notMember) });
			const { changed } = outcome;
			log.info('admin.access.role-changed', { groupId: group.id, changed: !!changed, role });
			const who = changed?.email ?? subject;
			if (!changed) return { message: `${who} did not hold a grant for this group.` };
			if (changed.from === role) return { message: `${who} was already ${ROLE_NAME[role]}.` };
			return { message: `${who} is now ${ROLE_NAME[role]}.` };
		} catch (e) {
			log.error('admin.access.role-change-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Role change failed — see server logs.' });
		}
	},

	revoke: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const subject = String((await request.formData()).get('subject') ?? '').trim();
		if (!subject) return fail(400, { error: 'Missing admin to revoke.' });
		if (subject.toLowerCase() === (locals.user?.subject ?? '').toLowerCase()) {
			return fail(400, { error: SELF_REVOKE_REFUSED });
		}
		try {
			const outcome = await withTransaction(async (client) => {
				if (!(await lockAdminChange(client, group.id, locals.user?.subject ?? ''))) {
					return { refused: true as const };
				}
				const removed = await revokeGroupAdmin(client, group.id, subject);
				if (removed) {
					await auditIn(client, {
						...actorOf(locals.user),
						category: 'authz',
						action: 'group-admin.revoked',
						groupId: group.id,
						groupSlug: group.slug,
						targetEmail: removed.email,
						targetSubject: removed.subject,
						before: { subject: removed.subject, email: removed.email },
						meta: { role: removed.role }
					});
				}
				return { refused: false as const, removed };
			});
			if (outcome.refused) return fail(403, { error: NO_LONGER_ADMIN });
			const { removed } = outcome;
			log.info('admin.access.revoked', { groupId: group.id, removed: !!removed });
			const who = removed?.email ?? subject;
			if (!removed) return { message: `${who} did not hold a grant for this group.` };
			if (isAdmin(removed.subject)) {
				return {
					message: `Removed ${who}'s grant for this group. ${who} is listed in ADMIN_SUBJECTS and still administers every group.`
				};
			}
			return { message: `${who} is no longer ${ROLE_NAME[removed.role]}.` };
		} catch (e) {
			log.error('admin.access.revoke-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Revoke failed — see server logs.' });
		}
	}
};
