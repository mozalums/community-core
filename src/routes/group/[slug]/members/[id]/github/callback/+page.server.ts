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
	const group = await getGroupBySlug(params.slug);
	if (!group) throw error(404, 'No such community');
	const member = await getMemberById(group.id, params.id);
	if (!member) throw error(404, 'No such member');

	// Single-use whatever happens next, so a refused attempt cannot be retried
	// from the same state.
	const cookie = flowCookie(dev);
	const flow = parseFlow(cookies.get(cookie.name));
	cookies.delete(cookie.name, { path: cookie.options.path });

	const editHref = `${groupBase(url.pathname, params.slug)}/members/${memberRef(member)}/edit`;
	const refuse = (reason: Refusal) => {
		log.warn('github.link.refused', { groupId: group.id, memberId: member.id, reason });
		return { refusal: REFUSALS[reason], editHref: reason === 'not-yours' ? null : editHref };
	};

	const user = locals.user;
	if (!user || !canEditMember(member, user, false)) return refuse('not-yours');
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
	if (
		(await linkGithub({ group, memberId: member.id, account, actor: actorOf(user) })) === 'taken'
	) {
		return refuse('taken');
	}
	log.info('github.link.connected', { groupId: group.id, memberId: member.id });
	throw redirect(303, safeLocalPath(flow!.returnTo, editHref));
};
