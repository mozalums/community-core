import { listRequests } from '$lib/server/requests';
import { apiJson, authenticateApi } from '$lib/server/api';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, params }) => {
	const caller = await authenticateApi(request, params.slug, 'read');
	if (caller instanceof Response) return caller;
	return apiJson(200, { requests: await listRequests(caller.group) });
};
