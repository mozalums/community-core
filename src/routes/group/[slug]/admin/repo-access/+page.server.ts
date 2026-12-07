import { error, fail } from '@sveltejs/kit';
import { requireGroupAdmin } from '$lib/server/route-guards';
import { actorOf } from '$lib/server/audit';
import { log } from '$lib/server/log';
import {
	REPO_ACCESS,
	failureAction,
	repoAccessOverview,
	syncRepoAccess
} from '$lib/server/repo-access';
import type { Actions, PageServerLoad } from './$types';

// Only the group repo_access names has this page; every other group's is a 404.
// The load and the action each check the grant themselves, like every admin
// page: a leaf-only `__data.json` request and a form dispatch skip the layout.
async function configuredGroup(params: { slug: string }, locals: App.Locals) {
	const group = await requireGroupAdmin(params, locals);
	if (!REPO_ACCESS || REPO_ACCESS.group !== group.slug) throw error(404, 'Not found');
	return { group, cfg: REPO_ACCESS };
}

export const load: PageServerLoad = async ({ params, locals }) => {
	const { group, cfg } = await configuredGroup(params, locals);
	const overview = await repoAccessOverview(group.id);
	const failed = overview.lastRun?.outcome === 'failed';
	return {
		repo: cfg.repo,
		permission: cfg.permission,
		...overview,
		failure: failed ? failureAction(overview.lastRun!.detail) : null
	};
};

const OUTCOME: Record<string, string> = {
	ok: 'Sync finished.',
	limited: 'Sync stopped at a GitHub rate or invitation limit; the next run continues.',
	busy: 'Another sync is running. Its result shows here when it finishes.'
};

export const actions: Actions = {
	sync: async ({ params, locals }) => {
		const { group } = await configuredGroup(params, locals);
		try {
			const r = await syncRepoAccess({ actor: actorOf(locals.user) });
			if (!r) throw error(404, 'Not found');
			if (r.outcome === 'failed')
				return fail(502, { error: `Sync failed: ${r.detail} ${failureAction(r.detail).text}` });
			return { message: OUTCOME[r.outcome] };
		} catch (e) {
			if ((e as { status?: number }).status === 404) throw e;
			log.error('repo-access.sync-now-failed', { groupId: group.id, error: e as Error });
			// A run makes its GitHub calls and its database writes one at a time,
			// so an error can arrive after some of them landed. Nothing rolls back.
			return fail(500, {
				error:
					'Sync stopped on an error. Changes made before it stay made. Press Sync now to finish, or wait for the next automatic sync within the hour.'
			});
		}
	}
};
