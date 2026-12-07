// The member row's GitHub columns bound to the app's pool: read, link and
// disconnect. The writes and their audit rows are in member-write-core.ts with
// every other member write; GitHub and Redis are in github-oauth.ts.

import type { GithubAccount } from '$lib/server/github-oauth';
import {
	githubBlockedIn,
	linkGithubIn,
	unlinkGithubIn,
	type GithubLinkInput
} from '$lib/server/member-write-core';
import { query, withTransaction } from '$lib/server/postgres';
import { REPO_ACCESS, requestRepoSync } from '$lib/server/repo-access';

export async function readGithubLogin(memberId: string): Promise<string | null> {
	const { rows } = await query<{ github_login: string }>(
		`SELECT github_login FROM member WHERE id = $1 AND github_user_id IS NOT NULL`,
		[memberId]
	);
	return rows[0]?.github_login ?? null;
}

// Whether a block keeps this member from linking any GitHub account here.
export async function memberGithubBlocked(groupId: string, memberId: string): Promise<boolean> {
	return githubBlockedIn({ query } as never, groupId, { memberId });
}

const UNIQUE_VIOLATION = '23505';

export async function linkGithub(
	input: GithubLinkInput & { account: GithubAccount }
): Promise<'linked' | 'taken' | 'not-yours' | 'blocked'> {
	try {
		const out = await withTransaction((client) =>
			linkGithubIn(client, { repo: REPO_ACCESS?.repo ?? null, ...input })
		);
		if (out === 'linked') requestRepoSync('github-connected');
		return out;
	} catch (e) {
		// Two members finishing with one account at once: the index decides.
		if ((e as { code?: string }).code === UNIQUE_VIOLATION) return 'taken';
		throw e;
	}
}

export async function unlinkGithub(input: GithubLinkInput): Promise<boolean | 'not-yours'> {
	const out = await withTransaction((client) =>
		unlinkGithubIn(client, { repo: REPO_ACCESS?.repo ?? null, ...input })
	);
	if (out === true) requestRepoSync('github-disconnected');
	return out;
}
