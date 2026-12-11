import { json } from '@sveltejs/kit';
import { requireDirectoryAccess } from '$lib/server/route-guards';
import { searchPlaces } from '$lib/server/geo/places';
import { query } from '$lib/server/postgres';
import type { RequestHandler } from './$types';

// The place picker's suggestions: GET ?q=<typed> answers at most ten places as
// { id, label }, from the vendored gazetteer and nothing else; the typed text
// never leaves this server. Members and group admins only. The hooks gate this
// route with the directory, so a guest gets the directory's refusal before the
// handler runs, and requireDirectoryAccess repeats it for any caller that
// reaches the handler another way.
export const GET: RequestHandler = async ({ params, locals, url }) => {
	await requireDirectoryAccess(params, locals);
	const places = await searchPlaces({ query }, url.searchParams.get('q') ?? '');
	return json(places, { headers: { 'cache-control': 'private, no-store' } });
};
