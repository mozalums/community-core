import { fail } from '@sveltejs/kit';
import { updateNearbySettings } from '$lib/server/groups';
import { requireGroupAdmin } from '$lib/server/route-guards';
import { log } from '$lib/server/log';
import { query, withTransaction } from '$lib/server/postgres';
import { auditIn, actorOf } from '$lib/server/audit';
import { MAX_QUERY_PLACES, placeLabel, placesForQuery } from '$lib/server/geo/places';
import {
	nearbyColumns,
	nearbyFormValues,
	nearbyPreviewLine,
	parseNearby,
	readNearbyForm,
	type NearbyFormValues,
	type NearbyProblem
} from '$lib/nearby';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	return { values: nearbyFormValues(group) };
};

// A refused value fails 400 naming the field and the rule, with what the admin
// typed echoed back into the form.
function refuse(problem: NearbyProblem, values: NearbyFormValues, city: string) {
	return fail(400, { error: problem.message, field: problem.field, values, city });
}

export const actions: Actions = {
	preview: async ({ request, params, locals }) => {
		await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const values = readNearbyForm(form);
		const city = String(form.get('city') ?? '').trim();
		const parsed = parseNearby(values);
		if (parsed.problem) return refuse(parsed.problem, values, city);
		const places = city ? await placesForQuery({ query }, city) : [];
		const lines = places
			.slice(0, MAX_QUERY_PLACES)
			.map((p) =>
				nearbyPreviewLine({ label: placeLabel(p), population: p.population }, parsed.settings)
			);
		return { values, city, lines };
	},

	save: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const values = readNearbyForm(form);
		const parsed = parseNearby(values);
		if (parsed.problem)
			return refuse(parsed.problem, values, String(form.get('city') ?? '').trim());
		const next = parsed.settings;

		try {
			const changed = await withTransaction(async (client) => {
				const previous = await updateNearbySettings(client, group.id, next);
				if (!previous) throw new Error('group row vanished during save');
				const before = nearbyColumns(previous);
				const after = nearbyColumns(next);
				if (JSON.stringify(before) === JSON.stringify(after)) return false;
				await auditIn(client, {
					...actorOf(locals.user),
					category: 'content',
					action: 'location.updated',
					groupId: group.id,
					groupSlug: group.slug,
					before,
					after
				});
				return true;
			});
			log.info('admin.location.saved', { groupId: group.id, changed });
		} catch (e) {
			log.error('admin.location.save-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Save failed — see server logs.', values });
		}

		return { saved: true, values: nearbyFormValues(next) };
	}
};
