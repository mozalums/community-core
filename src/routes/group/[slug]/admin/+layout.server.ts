import { error } from '@sveltejs/kit';
import { REPO_ACCESS } from '$lib/server/repo-access';
import type { LayoutServerLoad } from './$types';

// Group-admin gate. Hooks already require a signed-in user on /group/*/admin; the
// parent group layout resolved isGroupAdmin (group_admin row OR global superadmin).
//
// A refusal costs the refused nothing. An admin link pasted into a group thread
// reaches mostly non-admins, and with email-only auth anyone signed out here pays
// an inbox round trip to get back in — so the session is left alone, the way
// hooks.server.ts already leaves a guest's alone. The 403 renders through
// group/[slug]/+error.svelte, which names the signed-in identity and offers
// sign-out as a choice for the person who really is in the wrong account.
//
// A moderator gets in only on the request queue. Every other admin page and
// action refuses them on its own (requireGroupAdmin), so this check is for the
// full-page render, where it keeps the admin shell off a page they cannot use.
const MODERATOR_ROUTES: ReadonlySet<string> = new Set(['/group/[slug]/admin/requests']);

export const load: LayoutServerLoad = async ({ parent, route }) => {
	const { isGroupAdmin, groupRole, group } = await parent();
	if (isGroupAdmin) {
		return { repoAccess: !!REPO_ACCESS && REPO_ACCESS.group === group?.slug };
	}
	if (groupRole === 'moderator' && MODERATOR_ROUTES.has(route?.id ?? '')) {
		return { repoAccess: false };
	}
	throw error(403, 'Group admins only');
};
