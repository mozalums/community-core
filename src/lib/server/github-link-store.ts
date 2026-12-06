// The member row's GitHub columns bound to the app's pool: read, link and
// disconnect. The writes and their audit rows are in member-write-core.ts with
// every other member write; GitHub and Redis are in github-oauth.ts.

import type { GithubAccount } from '$lib/server/github-oauth';
import { linkGithubIn, unlinkGithubIn, type GithubLinkInput } from '$lib/server/member-write-core';
import { query, withTransaction } from '$lib/server/postgres';

export async function readGithubLogin(memberId: string): Promise<string | null> {
	const { rows } = await query<{ github_login: string }>(
		`SELECT github_login FROM member WHERE id = $1 AND github_user_id IS NOT NULL`,
		[memberId]
	);
	return rows[0]?.github_login ?? null;
}

const UNIQUE_VIOLATION = '23505';

export async function linkGithub(
	input: GithubLinkInput & { account: GithubAccount }
): Promise<'linked' | 'taken' | 'not-yours'> {
	try {
		return await withTransaction((client) => linkGithubIn(client, input));
	} catch (e) {
		// Two members finishing with one account at once: the index decides.
		if ((e as { code?: string }).code === UNIQUE_VIOLATION) return 'taken';
		throw e;
	}
}

export function unlinkGithub(input: GithubLinkInput): Promise<boolean | 'not-yours'> {
	return withTransaction((client) => unlinkGithubIn(client, input));
}
