import { getMemberById } from '$lib/server/members';
import { avatarIdsByEmailMd5 } from '$lib/server/avatars';
import { apiJson, authenticateApi, directoryEntry } from '$lib/server/api';
import type { RequestHandler } from './$types';

// The same entry the list returns, never the profile: getMemberById also reads
// private_data, and directoryEntry is what keeps it out of the response.
export const GET: RequestHandler = async ({ request, params }) => {
	const caller = await authenticateApi(request, params.slug, 'read');
	if (caller instanceof Response) return caller;
	const member = await getMemberById(caller.group.id, params.id);
	if (!member) return apiJson(404, { error: 'not_found' });
	const avatarIds = await avatarIdsByEmailMd5().catch(() => new Map<string, string>());
	return apiJson(200, { member: directoryEntry(member, avatarIds) });
};
