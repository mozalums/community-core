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
	readPreviewedForm,
	type NearbyFormValues
} from '$lib/nearby';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	return { values: nearbyFormValues(group) };
};

// The answer to a preview: the posted values echoed into the form, one line
// per place the city resolves to as search resolves it, and the same values
// as the previewed ones a Save must match. A refused value previews nothing,
// so the button stays Preview.
async function preview(form: FormData, values: NearbyFormValues) {
	const city = String(form.get('city') ?? '').trim();
	const parsed = parseNearby(values);
	if (parsed.problem) {
		return fail(400, { error: parsed.problem.message, field: parsed.problem.field, values, city });
	}
	const places = city ? await placesForQuery({ query }, city) : [];
	const lines = places
		.slice(0, MAX_QUERY_PLACES)
		.map((p) =>
			nearbyPreviewLine({ label: placeLabel(p), population: p.population }, parsed.settings)
		);
	return { previewed: values, values, city, lines };
}

// Save commits only the settings the last preview showed: the posted values
// must parse to the same eight the hidden previewed fields hold.
function matchesPreview(values: NearbyFormValues, form: FormData): boolean {
	const shown = readPreviewedForm(form);
	if (!shown) return false;
	const a = parseNearby(values);
	const b = parseNearby(shown);
	if (!a.settings || !b.settings) return false;
	return JSON.stringify(nearbyColumns(a.settings)) === JSON.stringify(nearbyColumns(b.settings));
}

export const actions: Actions = {
	preview: async ({ request, params, locals }) => {
		await requireGroupAdmin(params, locals);
		const form = await request.formData();
		return preview(form, readNearbyForm(form));
	},

	save: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const values = readNearbyForm(form);
		if (!matchesPreview(values, form)) return preview(form, values);
		const next = parseNearby(values).settings!;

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
