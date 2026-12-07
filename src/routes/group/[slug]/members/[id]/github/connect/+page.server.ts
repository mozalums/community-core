import { error, fail, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import { getGroupBySlug } from '$lib/server/groups';
import { canEditMember, getMemberById } from '$lib/server/members';
import {
	GITHUB_LINK_ENABLED,
	REFUSALS,
	flowCookie,
	githubOAuthClient,
	startFlow
} from '$lib/server/github-link';
import { memberGithubBlocked, readGithubLogin } from '$lib/server/github-link-store';
import { connectRateLimited } from '$lib/server/github-oauth';
import { log } from '$lib/server/log';
import { groupBase, isUuid, memberRef } from '$lib/group-nav';
import type { Actions, PageServerLoad } from './$types';

// The member's own row only, never a group admin's: whoever finishes the flow
// is the GitHub account the row will vouch for.
async function ownRow(params: { slug: string; id: string }, locals: App.Locals) {
	if (!GITHUB_LINK_ENABLED) throw error(404, 'Not found');
	const group = await getGroupBySlug(params.slug);
	if (!group) throw error(404, 'No such community');
	const member = await getMemberById(group.id, params.id);
	if (!member) throw error(404, 'No such member');
	const user = locals.user;
	if (!user || !canEditMember(member, user, false)) {
		if (!isUuid(params.id)) throw error(404, 'No such member');
		throw error(403, 'You can only connect GitHub to your own profile');
	}
	return { group, member, user };
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const { member } = await ownRow(params, locals);
	return {
		login: await readGithubLogin(member.id),
		editHref: `${groupBase(url.pathname, params.slug)}/members/${memberRef(member)}/edit`
	};
};

export const actions: Actions = {
	default: async ({ params, locals, url, cookies }) => {
		const { group, member, user } = await ownRow(params, locals);
		if (await memberGithubBlocked(group.id, member.id)) {
			log.warn('github.link.refused', {
				groupId: group.id,
				memberId: member.id,
				reason: 'blocked'
			});
			return fail(403, { refusal: REFUSALS.blocked });
		}
		if (await connectRateLimited(member.id)) {
			log.warn('github.link.rate-limited', { memberId: member.id });
			return fail(429, { refusal: REFUSALS['rate-limited'] });
		}
		const base = groupBase(url.pathname, params.slug);
		const flow = startFlow({
			client: githubOAuthClient(env),
			memberId: member.id,
			subject: user.subject,
			returnTo: `${base}/members/${memberRef(member)}/edit`,
			redirectUri: `${url.origin}${base}/members/${member.id}/github/callback`
		});
		const cookie = flowCookie(dev);
		cookies.set(cookie.name, flow.cookie, cookie.options);
		throw redirect(303, flow.authorizeUrl);
	}
};
