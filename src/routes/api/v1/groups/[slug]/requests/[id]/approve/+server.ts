import { approveAndNotify, requestExists } from '$lib/server/requests';
import { apiActor, apiJson, authenticateApi } from '$lib/server/api';
import { isUuid } from '$lib/group-nav';
import type { RequestHandler } from './$types';

// The same decision Admin > Requests makes, approval email included.
export const POST: RequestHandler = async ({ request, params, url }) => {
	const caller = await authenticateApi(request, params.slug, 'write');
	if (caller instanceof Response) return caller;
	if (!isUuid(params.id)) return apiJson(404, { error: 'not_found' });
	const { actor, meta } = apiActor(caller.token);
	const approved = await approveAndNotify(
		caller.group,
		params.id,
		actor,
		`${url.origin}/login`,
		meta
	);
	if (approved)
		return apiJson(200, { id: params.id, status: 'approved', memberId: approved.memberId });
	return (await requestExists(caller.group, params.id))
		? apiJson(409, { error: 'not_pending' })
		: apiJson(404, { error: 'not_found' });
};
