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
import {
	approveAccess,
	blockGithub,
	denyAccess,
	removeAccess,
	repoAccessAdminView,
	setMode,
	unblockGithub,
	type BlockOutcome,
	type DecisionOutcome,
	type RemoveOutcome
} from '$lib/server/repo-access-requests';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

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
	const [overview, view] = await Promise.all([
		repoAccessOverview(group.id),
		repoAccessAdminView(group.id, cfg)
	]);
	const failed = overview.lastRun?.outcome === 'failed';
	return {
		repo: cfg.repo,
		permission: cfg.permission,
		...overview,
		...view,
		failure: failed ? failureAction(overview.lastRun!.detail) : null
	};
};

const OUTCOME: Record<string, string> = {
	ok: 'Sync finished.',
	limited: 'Sync stopped at a GitHub rate or invitation limit; the next run continues.',
	busy: 'Another sync is running. Its result shows here when it finishes.'
};

// Every decision action: the configured group's admins only, the admin's own
// identity for the audit row, and the posted member id. Anyone else, an admin
// of another group included, gets the same 404 an unconfigured group's page
// does, before the form is read.
async function decision(event: RequestEvent) {
	const { group } = await configuredGroup(event.params, event.locals).catch((e) => {
		throw (e as { status?: number }).status === 403 ? error(404, 'Not found') : e;
	});
	const user = event.locals.user!;
	const form = await event.request.formData();
	return {
		group,
		form,
		admin: { group, actor: actorOf(user), user: { subject: user.subject, email: user.email } },
		memberId: String(form.get('memberId') ?? '')
	};
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GITHUB_ID = /^[1-9][0-9]{0,18}$/;

// The request and account the form was rendered for; null when the form
// carries no complete binding, which no decision accepts.
function binding(form: FormData) {
	const requestId = String(form.get('requestId') ?? '');
	const githubUserId = String(form.get('githubUserId') ?? '');
	return UUID.test(requestId) && GITHUB_ID.test(githubUserId) ? { requestId, githubUserId } : null;
}

const STALE = 'That request has changed since the page loaded. Reload and try again.';
const DECIDED: Record<Exclude<DecisionOutcome, 'done' | 'off'>, string> = {
	gone: STALE,
	relinked:
		'That member has linked a different GitHub account since the denial, so there is nothing to approve. They can request again once the 30 days are up.'
};

function decided(out: DecisionOutcome, message: string) {
	if (out === 'off') throw error(404, 'Not found');
	return out === 'done' ? { message } : fail(409, { error: DECIDED[out] });
}

const REMOVED: Record<Exclude<RemoveOutcome, 'off' | 'gone'>, string> = {
	done: 'Approval removed. Nothing had been granted on GitHub yet.',
	revoking: 'Access removed. The next sync revokes it on GitHub.',
	unmanaged:
		'Approval removed. The sync did not grant this access and will not remove it: remove the collaborator on GitHub.'
};

const BLOCK_REFUSED: Record<Exclude<BlockOutcome, 'done' | 'off'>, string> = {
	'bad-login': 'That is not a GitHub login.',
	'unknown-login': 'GitHub has no account with that login. Nothing was blocked.',
	github: 'GitHub could not be reached to look up that login. Nothing was blocked; try again.',
	'no-member': 'No such member in this group.',
	exists: 'That is already blocked.'
};

export const actions: Actions = {
	approve: async (event) => {
		const { admin, memberId, form } = await decision(event);
		const bound = binding(form);
		if (!UUID.test(memberId) || !bound) return fail(400, { error: 'No request was chosen.' });
		return decided(
			await approveAccess({ ...admin, memberId, ...bound }),
			'Approved. The next sync invites them.'
		);
	},
	deny: async (event) => {
		const { admin, memberId, form } = await decision(event);
		const bound = binding(form);
		if (!UUID.test(memberId) || !bound) return fail(400, { error: 'No request was chosen.' });
		const reason = String(form.get('reason') ?? '');
		return decided(await denyAccess({ ...admin, memberId, reason, ...bound }), 'Denied.');
	},
	remove: async (event) => {
		const { admin, memberId, form } = await decision(event);
		const githubUserId = String(form.get('githubUserId') ?? '');
		const requestId = String(form.get('requestId') ?? '');
		if (!UUID.test(memberId) || !GITHUB_ID.test(githubUserId) || (requestId && !UUID.test(requestId)))
			return fail(400, { error: 'No member was chosen.' });
		const out = await removeAccess({ ...admin, memberId, githubUserId, requestId: requestId || null });
		if (out === 'off') throw error(404, 'Not found');
		if (out === 'gone') return fail(409, { error: STALE });
		return { message: REMOVED[out] };
	},
	mode: async (event) => {
		const { admin, form } = await decision(event);
		const mode = String(form.get('mode') ?? '');
		if (mode !== 'automatic' && mode !== 'confirmed') return fail(400, { error: 'Choose a mode.' });
		const out = await setMode({ ...admin, mode });
		if (out === 'off') throw error(404, 'Not found');
		return { message: out === 'done' ? `Mode set to ${mode}.` : `The mode was already ${mode}.` };
	},
	block: async (event) => {
		const { admin, form, memberId } = await decision(event);
		const login = String(form.get('login') ?? '').trim();
		const reason = String(form.get('reason') ?? '');
		let target: { memberId: string } | { login: string };
		if (login) target = { login };
		else if (UUID.test(memberId)) target = { memberId };
		else return fail(400, { error: 'Choose a member or enter a GitHub login.' });
		const out = await blockGithub({ ...admin, target, reason });
		if (out === 'off') throw error(404, 'Not found');
		if (out !== 'done') return fail(out === 'github' ? 502 : 400, { error: BLOCK_REFUSED[out] });
		return {
			message: 'Blocked. Any matching link is removed and the next sync revokes its access.'
		};
	},
	unblock: async (event) => {
		const { admin, form } = await decision(event);
		const blockId = String(form.get('blockId') ?? '');
		if (!UUID.test(blockId)) return fail(400, { error: 'No block was chosen.' });
		const out = await unblockGithub({ ...admin, blockId });
		if (out === 'off') throw error(404, 'Not found');
		return {
			message: out === 'done' ? 'Unblocked. Nothing is restored.' : 'That block was already gone.'
		};
	},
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
