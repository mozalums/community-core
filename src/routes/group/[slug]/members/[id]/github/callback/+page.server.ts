import { error, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
import { getGroupBySlug } from '$lib/server/groups';
import { canEditMember, getMemberById } from '$lib/server/members';
import {
	GITHUB_LINK_ENABLED,
	REFUSALS,
	flowCookie,
	githubOAuthClient,
	parseFlow,
	stateMatches,
	type Refusal
} from '$lib/server/github-link';
import { linkGithub } from '$lib/server/github-link-store';
import { readGithubAccount, spendCode } from '$lib/server/github-oauth';
import { actorOf } from '$lib/server/audit-core';
import { safeLocalPath } from '$lib/callback-path';
import { log } from '$lib/server/log';
import { groupBase, memberRef } from '$lib/group-nav';
import type { PageServerLoad } from './$types';

// Where GitHub sends the member back. Every refusal leaves the row as it was
// and renders its sentence here; only a stored link redirects.
export const load: PageServerLoad = async ({ params, locals, url, cookies }) => {
	if (!GITHUB_LINK_ENABLED) throw error(404, 'Not found');

	// Single-use whatever happens next, so a refused attempt cannot be retried
	// from the same state.
	const cookie = flowCookie(dev);
	const flow = parseFlow(cookies.get(cookie.name));
	cookies.delete(cookie.name, { path: cookie.options.path });

	// The hooks and the members layout let a guest through to this one page, so
	// a session that ended while the member was on GitHub gets this sentence
	// rather than a login bounce that drops the code. A guest learns nothing
	// about the group or the row: the refusal comes before either lookup.
	const user = locals.user;
	if (!user) {
		log.warn('github.link.refused', { reason: 'not-yours' satisfies Refusal });
		return { refusal: REFUSALS['not-yours'], editHref: null };
	}

	const group = await getGroupBySlug(params.slug);
	if (!group) throw error(404, 'No such community');
	// The members layout lets non-members reach this page, so a missing row
	// answers like someone else's: a 404 here would tell them which ids exist.
	const member = await getMemberById(group.id, params.id);
	if (!member) {
		log.warn('github.link.refused', { groupId: group.id, reason: 'not-yours' satisfies Refusal });
		return { refusal: REFUSALS['not-yours'], editHref: null };
	}

	const editHref = `${groupBase(url.pathname, params.slug)}/members/${memberRef(member)}/edit`;
	const refuse = (reason: Refusal) => {
		log.warn('github.link.refused', { groupId: group.id, memberId: member.id, reason });
		return { refusal: REFUSALS[reason], editHref: reason === 'not-yours' ? null : editHref };
	};

	if (!canEditMember(member, user, false)) return refuse('not-yours');
	if (
		!stateMatches(flow, url.searchParams.get('state')) ||
		flow!.memberId !== member.id ||
		flow!.subject !== user.subject
	) {
		return refuse('state');
	}
	if (url.searchParams.has('error')) return refuse('denied');
	const code = url.searchParams.get('code');
	if (!code) return refuse('state');
	if (!(await spendCode(code))) return refuse('reused');

	const account = await readGithubAccount(
		githubOAuthClient(env),
		code,
		flow!.verifier,
		`${url.origin}${url.pathname}`
	);
	if (typeof account === 'string') return refuse(account);
	const linked = await linkGithub({
		group,
		memberId: member.id,
		owner: user,
		account,
		actor: actorOf(user)
	});
	if (linked !== 'linked') return refuse(linked);
	log.info('github.link.connected', { groupId: group.id, memberId: member.id });
	throw redirect(303, safeLocalPath(flow!.returnTo, editHref));
};
