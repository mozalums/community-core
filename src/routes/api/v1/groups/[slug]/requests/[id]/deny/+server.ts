import { denyAndRevoke, requestExists } from '$lib/server/requests';
import { apiActor, apiJson, authenticateApi } from '$lib/server/api';
import { isUuid } from '$lib/group-nav';
import type { RequestHandler } from './$types';

const REASON_MAX = 500;

// An empty body is a denial with no reason. Anything else must be a JSON
// object whose `reason`, when present, is a string or null.
async function readReason(request: Request): Promise<{ reason: string | null } | Response> {
	const text = await request.text();
	if (!text.trim()) return { reason: null };
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return apiJson(400, { error: 'invalid_json' });
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return apiJson(400, { error: 'invalid_json' });
	}
	const raw = (body as { reason?: unknown }).reason;
	if (raw === undefined || raw === null) return { reason: null };
	if (typeof raw !== 'string') return apiJson(400, { error: 'invalid_reason' });
	const reason = raw.trim();
	if (reason.length > REASON_MAX) {
		return apiJson(400, { error: 'invalid_reason', max: REASON_MAX });
	}
	return { reason: reason || null };
}

// The same decision Admin > Requests makes: the denial, then the applicant's
// sessions revoked.
export const POST: RequestHandler = async ({ request, params }) => {
	const caller = await authenticateApi(request, params.slug, 'write');
	if (caller instanceof Response) return caller;
	const parsed = await readReason(request);
	if (parsed instanceof Response) return parsed;
	if (!isUuid(params.id)) return apiJson(404, { error: 'not_found' });
	const { actor, meta } = apiActor(caller.token);
	const denied = await denyAndRevoke(caller.group, params.id, actor, parsed.reason, meta);
	if (denied) return apiJson(200, { id: params.id, status: 'denied' });
	return (await requestExists(caller.group, params.id))
		? apiJson(409, { error: 'not_pending' })
		: apiJson(404, { error: 'not_found' });
};
