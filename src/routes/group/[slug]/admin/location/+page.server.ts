import { fail } from '@sveltejs/kit';
import { updateNearbySettings } from '$lib/server/groups';
import { requireGroupAdmin } from '$lib/server/route-guards';
import { log } from '$lib/server/log';
import { query, withTransaction } from '$lib/server/postgres';
import { auditIn, actorOf } from '$lib/server/audit';
import { findPlace, placeLabel, placesForQuery } from '$lib/server/geo/places';
import {
	nearbyColumns,
	nearbyFormValues,
	nearbyPreviewLine,
	parseNearby,
	readNearbyForm
} from '$lib/nearby';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	return { values: nearbyFormValues(group) };
};

type PreviewPlace = { id: number; label: string; population: number };

// The place the preview city names: the one the picker chose, or without
// JavaScript the place a search for the typed text would center on first.
async function previewPlace(form: FormData): Promise<PreviewPlace | null> {
	const picked = String(form.get('city:place') ?? '').trim();
	const db = { query };
	if (/^\d{1,9}$/.test(picked)) {
		const p = await findPlace(db, Number(picked));
		if (p) return { id: p.id, label: placeLabel(p), population: p.population };
	}
	const text = String(form.get('city') ?? '').trim();
	const [p] = text ? await placesForQuery(db, text) : [];
	return p ? { id: p.id, label: placeLabel(p), population: p.population } : null;
}

export const actions: Actions = {
	save: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);
		const values = readNearbyForm(await request.formData());
		const parsed = parseNearby(values);
		if (parsed.problem) {
			return fail(400, { error: parsed.problem.message, field: parsed.problem.field, values });
		}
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
	},

	// Computes the preview line from the posted values and saves nothing. The
	// form posts here without JavaScript; with it, the page asks only for the
	// chosen place's population and computes the line itself as values change.
	preview: async ({ request, params, locals }) => {
		await requireGroupAdmin(params, locals);
		const form = await request.formData();
		const values = readNearbyForm(form);
		const city = String(form.get('city') ?? '').trim();
		const place = await previewPlace(form);
		const parsed = parseNearby(values);
		const echo = { previewed: true, values, city, place };
		if (parsed.problem) {
			return fail(400, { ...echo, error: parsed.problem.message, field: parsed.problem.field });
		}
		return { ...echo, line: place ? nearbyPreviewLine(place, parsed.settings) : null };
	}
};
