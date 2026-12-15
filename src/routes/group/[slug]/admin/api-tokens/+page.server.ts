import { fail } from '@sveltejs/kit';
import { requireGroupAdmin } from '$lib/server/route-guards';
import {
	API_TOKEN_NAME_MAX,
	createApiToken,
	isApiTokenLevel,
	listApiTokens,
	revokeApiToken
} from '$lib/server/api-tokens';
import { actorOf } from '$lib/server/audit';
import { log } from '$lib/server/log';
import type { Actions, PageServerLoad } from './$types';

// Admins only, on the load and on every action. A moderator reaches the
// request queue and nothing that could mint a credential: a token is access
// that outlives the session that made it.
export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	return { tokens: await listApiTokens(group.id) };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const actions: Actions = {
	// The plaintext rides in this one action response and nowhere else. A
	// reload re-runs the load, which has only the hash to show.
	create: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		const level = String(form.get('level') ?? '');
		if (!name)
			return fail(400, { error: 'Give the token a name, so you can tell it apart later.' });
		if (name.length > API_TOKEN_NAME_MAX) {
			return fail(400, { error: `Keep the name to ${API_TOKEN_NAME_MAX} characters.` });
		}
		if (!isApiTokenLevel(level)) return fail(400, { error: 'Pick read-only or read-write.' });
		try {
			const { token, plaintext } = await createApiToken(
				group,
				{ name, level },
				actorOf(locals.user)
			);
			return { created: { id: token.id, name: token.name, plaintext } };
		} catch (e) {
			log.error('api-token.create-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Could not create the token. Nothing was saved; try again.' });
		}
	},

	revoke: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const id = String((await request.formData()).get('id') ?? '').trim();
		if (!UUID.test(id)) return fail(400, { error: 'Missing token id.' });
		const revoked = await revokeApiToken(group, id, actorOf(locals.user));
		if (!revoked) {
			return fail(409, { error: 'That token is already revoked or no longer exists.' });
		}
		return { message: `Revoked ${revoked.name}. Requests made with it are refused from now on.` };
	}
};
