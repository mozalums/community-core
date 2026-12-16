import { listMembers } from '$lib/server/members';
import { avatarIdsByEmailMd5 } from '$lib/server/avatars';
import { apiJson, authenticateApi, directoryEntry } from '$lib/server/api';
import { isUuid } from '$lib/group-nav';
import type { RequestHandler } from './$types';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// The cursor is the id of the last member on the previous page, so a member
// added or removed elsewhere in the list does not shift the next page by one.
// A cursor naming a member no longer in the directory is refused rather than
// guessed at: the caller restarts from the first page.
export const GET: RequestHandler = async ({ request, params, url }) => {
	const caller = await authenticateApi(request, params.slug, 'read');
	if (caller instanceof Response) return caller;

	const rawLimit = url.searchParams.get('limit');
	const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		return apiJson(400, { error: 'invalid_limit', max: MAX_LIMIT });
	}
	const cursor = url.searchParams.get('cursor');
	if (cursor !== null && !isUuid(cursor)) return apiJson(400, { error: 'invalid_cursor' });

	const all = await listMembers(caller.group.id);
	let start = 0;
	if (cursor !== null) {
		const at = all.findIndex((m) => m.id === cursor);
		if (at < 0) return apiJson(400, { error: 'invalid_cursor' });
		start = at + 1;
	}
	const page = all.slice(start, start + limit);
	const avatarIds = await avatarIdsByEmailMd5().catch(() => new Map<string, string>());
	return apiJson(200, {
		members: page.map((m) => directoryEntry(m, avatarIds)),
		nextCursor: start + limit < all.length ? page[page.length - 1].id : null
	});
};
