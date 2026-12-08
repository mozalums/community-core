import { fail } from '@sveltejs/kit';
import { updateLandingMd, updateShowcaseSettings, type ShowcaseSettings } from '$lib/server/groups';
import { countPublicMembers } from '$lib/server/members';
import { requireGroupAdmin } from '$lib/server/route-guards';
import { renderMarkdown } from '$lib/server/markdown';
import { log } from '$lib/server/log';
import { withTransaction } from '$lib/server/postgres';
import { auditIn, actorOf } from '$lib/server/audit';
import { clipText } from '$lib/server/audit-core';
import type { Actions, PageServerLoad } from './$types';

const MAX_LEN = 50_000;
const SHOWCASE_MAX = 500;

function showcaseOf(g: ShowcaseSettings) {
	return { enabled: g.showcaseEnabled, max: g.showcaseMax, random: g.showcaseRandom };
}

// The draft is unpublished until saved, so the load checks the grant itself;
// the admin layout's gate does not cover a leaf-only data request.
export const load: PageServerLoad = async ({ params, locals }) => {
	const group = await requireGroupAdmin(params, locals);
	const md = group.landingMd ?? '';
	return {
		md,
		preview: renderMarkdown(md),
		showcase: showcaseOf(group),
		optedIn: await countPublicMembers(group.id)
	};
};

// SvelteKit refuses a default action beside a named one, so the Markdown save
// is named too.
export const actions: Actions = {
	markdown: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);

		const form = await request.formData();
		const md = String(form.get('md') ?? '');
		if (md.length > MAX_LEN) {
			return fail(400, { error: `Too long (max ${MAX_LEN} chars).`, md });
		}

		try {
			await withTransaction(async (client) => {
				const previous = await updateLandingMd(client, group.id, md);
				await auditIn(client, {
					...actorOf(locals.user),
					category: 'content',
					action: 'landing.updated',
					groupId: group.id,
					groupSlug: group.slug,
					before: clipText(previous),
					after: clipText(md)
				});
			});
			log.info('admin.landing.saved', { groupId: group.id, len: md.length });
		} catch (e) {
			log.error('admin.landing.save-failed', { groupId: group.id, error: e as Error });
			return fail(500, { error: 'Save failed — see server logs.', md });
		}

		return { saved: true, md, preview: renderMarkdown(md) };
	},

	showcase: async ({ request, params, locals }) => {
		const group = await requireGroupAdmin(params, locals);

		const form = await request.formData();
		const enabled = form.get('enabled') === 'on';
		const random = form.get('random') === 'on';
		const rawMax = String(form.get('max') ?? '').trim();
		const echo = { enabled, max: rawMax, random };

		let max: number | null = null;
		if (rawMax !== '') {
			const n = /^\d+$/.test(rawMax) ? Number(rawMax) : NaN;
			if (!Number.isInteger(n) || n < 1 || n > SHOWCASE_MAX) {
				return fail(400, {
					showcaseError: `Maximum members shown must be a whole number from 1 to ${SHOWCASE_MAX}, or blank for no limit.`,
					showcaseValues: echo
				});
			}
			max = n;
		}
		const next: ShowcaseSettings = {
			showcaseEnabled: enabled,
			showcaseMax: max,
			showcaseRandom: random
		};

		try {
			const changed = await withTransaction(async (client) => {
				const previous = await updateShowcaseSettings(client, group.id, next);
				if (!previous) throw new Error('group row vanished during save');
				const before = showcaseOf(previous);
				const after = showcaseOf(next);
				if (JSON.stringify(before) === JSON.stringify(after)) return false;
				await auditIn(client, {
					...actorOf(locals.user),
					category: 'content',
					action: 'showcase.updated',
					groupId: group.id,
					groupSlug: group.slug,
					before,
					after
				});
				return true;
			});
			log.info('admin.showcase.saved', { groupId: group.id, changed });
		} catch (e) {
			log.error('admin.showcase.save-failed', { groupId: group.id, error: e as Error });
			return fail(500, {
				showcaseError: 'Save failed — see server logs.',
				showcaseValues: echo
			});
		}

		return {
			showcaseSaved: true,
			showcaseValues: { enabled, max: max === null ? '' : String(max), random }
		};
	}
};
