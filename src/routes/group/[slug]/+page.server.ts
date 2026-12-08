import { error, redirect } from '@sveltejs/kit';
import { getGroupBySlug } from '$lib/server/groups';
import { countMembers, listPublicMembers } from '$lib/server/members';
import { renderMarkdown } from '$lib/server/markdown';
import { skinCopy, withMemberCount } from '$lib/server/skin-copy';
import { groupBase } from '$lib/group-nav';
import type { PageServerLoad } from './$types';

// Public landing. Anyone already in the community (member or admin)
// skips the marketing splash straight to the directory. For guests: if the group
// has admin-authored landing Markdown, render it to HTML server-side (only HTML
// ships, never raw Markdown / scripts); otherwise the default Landing shows.
export const load: PageServerLoad = async ({ parent, params, url, setHeaders }) => {
	const { member, isGroupAdmin } = await parent();
	if (member || isGroupAdmin) {
		throw redirect(303, `${groupBase(url.pathname, params.slug)}/members`);
	}
	const group = await getGroupBySlug(params.slug);
	if (!group) throw error(404, 'No such community');
	// A shared cache holding one random draw would show every guest the same
	// members until it expired. Keyed on random alone so re-enabling the band
	// never serves a page a cache stored while it was hidden.
	if (group.showcaseRandom) {
		setHeaders({ 'cache-control': 'private, no-store' });
	}
	return {
		landingHtml: renderMarkdown(group.landingMd, { headingOffset: 1 }),
		heroHtml: skinCopy('landing-hero'),
		bandHtml: await withMemberCount(skinCopy('landing-band'), () => countMembers(group.id)),
		publicMembers: group.showcaseEnabled
			? await listPublicMembers(group.id, {
					max: group.showcaseMax,
					random: group.showcaseRandom
				})
			: []
	};
};
