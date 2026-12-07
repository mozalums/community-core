<script lang="ts">
	import { enhance } from '$app/forms';
	import type { ActionData, PageData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();
	const STATE = { invited: 'Invited', granted: 'Collaborator' } as const;
	const BUTTON =
		'rounded-md border border-gray-300 px-3 py-1 text-sm font-medium text-gray-700 transition hover:bg-gray-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-white/5';
	const DAY = 24 * 60 * 60 * 1000;
	const day = (iso: string) => iso.slice(0, 10);
	// Every known creation time shows its date and age; an account made in the
	// last 30 days is also flagged as the one worth a second look.
	function age(iso: string | null): { text: string; young: boolean } {
		if (!iso) return { text: 'unknown', young: false };
		const days = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / DAY));
		const ago =
			days < 60
				? `${days} ${days === 1 ? 'day' : 'days'}`
				: days < 730
					? `${Math.floor(days / 30)} months`
					: `${Math.floor(days / 365)} years`;
		return { text: `created ${ago} ago (${day(iso)})`, young: days < 30 };
	}
</script>

<section class="space-y-6">
	<h1 class="text-2xl font-bold tracking-tight">Repo access</h1>
	<p class="text-sm text-gray-500 dark:text-neutral-400">
		Members who request access, once approved, are invited to
		<a
			class="font-mono text-blue-700 hover:underline dark:text-blue-400"
			href={`https://github.com/${data.repo}`}
			rel="noopener noreferrer"
		>
			{data.repo}
		</a>
		with <span class="font-mono">{data.permission}</span> permission, and removed when they leave, give
		it up, or lose the approval. Collaborators added on GitHub by hand are never changed.
	</p>

	<div
		class="flex flex-wrap items-center gap-4 rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm dark:border-white/10 dark:bg-neutral-900"
		data-mode={data.mode}
	>
		<p class="text-sm">
			Mode: <span class="font-medium">{data.mode}</span>
			<span class="text-gray-500 dark:text-neutral-400">
				· {data.mode === 'automatic'
					? 'a request is approved as soon as it is made'
					: 'a request waits for an admin'}{data.modeSetBy ? '' : ' (the site default)'}
			</span>
		</p>
		<form method="POST" action="?/mode" use:enhance>
			<input
				type="hidden"
				name="mode"
				value={data.mode === 'automatic' ? 'confirmed' : 'automatic'}
			/>
			<button type="submit" class={BUTTON}>
				{data.mode === 'automatic' ? 'Switch to confirmed' : 'Switch to automatic'}
			</button>
		</form>
		{#if data.mode === 'confirmed' && data.requests.length}
			<p class="w-full text-xs text-gray-500 dark:text-neutral-400">
				Switching to automatic approves the {data.requests.length} waiting request(s) too.
			</p>
		{/if}
	</div>

	<div
		class="flex flex-wrap items-center gap-4 rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm dark:border-white/10 dark:bg-neutral-900"
	>
		<p class="text-sm" data-last-sync>
			{#if data.lastRun}
				Last sync <time datetime={data.lastRun.at}>
					{new Date(data.lastRun.at).toLocaleString()}
				</time>: <span class="font-medium">{data.lastRun.outcome}</span>{#if data.lastRun.detail}
					<span class="text-gray-500 dark:text-neutral-400"> · {data.lastRun.detail}</span>{/if}
			{:else}
				No sync has run yet.
			{/if}
		</p>
		<form method="POST" action="?/sync" use:enhance>
			<button
				type="submit"
				class="rounded-md border border-gray-300 px-3 py-1 text-sm font-medium text-gray-700 transition hover:bg-gray-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-white/5"
			>
				Sync now
			</button>
		</form>
	</div>
	{#if data.failure}
		<div
			class="rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-900 dark:border-red-500/30 dark:bg-red-950/40 dark:text-red-200"
			role="alert"
			data-sync-failed
		>
			<p class="font-semibold">The last sync failed.</p>
			<p class="mt-1">{data.failure.text}</p>
			{#if data.lastRun?.detail}
				<p class="mt-1 text-red-700/80 dark:text-red-300/80">Reason: {data.lastRun.detail}</p>
			{/if}
		</div>
	{/if}
	{#if form?.error}
		<p class="text-sm text-red-700 dark:text-red-400" role="alert">{form.error}</p>
	{:else if form?.message}
		<p class="text-sm text-gray-700 dark:text-neutral-300" role="status">{form.message}</p>
	{/if}

	<h2 class="text-lg font-semibold">Requests</h2>
	<table class="w-full text-left text-sm" data-requests>
		<thead class="text-xs uppercase tracking-wide text-gray-500 dark:text-neutral-400">
			<tr>
				<th class="py-2">Member</th><th>GitHub</th><th>Account</th><th>Requested</th><th></th>
			</tr>
		</thead>
		<tbody>
			{#each data.requests as r (r.memberId)}
				{@const a = age(r.githubCreatedAt)}
				<tr
					class="border-t border-gray-100 align-top dark:border-white/10"
					data-request={r.memberId}
				>
					<td class="py-2">
						<a
							class="text-blue-700 hover:underline dark:text-blue-400"
							href={`../members/${r.ref}`}
						>
							{r.name}
						</a>
					</td>
					<td class="font-mono">
						{#if r.login}
							<a
								class="text-blue-700 hover:underline dark:text-blue-400"
								href={`https://github.com/${r.login}`}
								rel="noopener noreferrer"
							>
								{r.login}
							</a>
						{/if}
					</td>
					<td
						class={a.young ? 'font-medium text-amber-700 dark:text-amber-400' : ''}
						data-young={a.young}
					>
						{a.young ? '⚠ ' : ''}{a.text}
					</td>
					<td><time datetime={r.requestedAt}>{new Date(r.requestedAt).toLocaleString()}</time></td>
					<td class="space-y-2">
						<form method="POST" action="?/approve" use:enhance>
							<input type="hidden" name="memberId" value={r.memberId} />
							<input type="hidden" name="requestId" value={r.requestId} />
							<input type="hidden" name="githubUserId" value={r.githubUserId} />
							<button type="submit" class={BUTTON}>Approve</button>
						</form>
						<form method="POST" action="?/deny" use:enhance class="flex gap-2">
							<input type="hidden" name="memberId" value={r.memberId} />
							<input type="hidden" name="requestId" value={r.requestId} />
							<input type="hidden" name="githubUserId" value={r.githubUserId} />
							<input
								name="reason"
								maxlength="500"
								placeholder="Reason (optional)"
								class="rounded-md border border-gray-300 px-2 py-1 text-sm dark:border-neutral-600 dark:bg-neutral-900"
							/>
							<button type="submit" class={BUTTON}>Deny</button>
						</form>
					</td>
				</tr>
			{:else}
				<tr><td colspan="5" class="py-2 text-gray-500">No request is waiting.</td></tr>
			{/each}
		</tbody>
	</table>

	{#if data.denied.length}
		<h2 class="text-lg font-semibold">Not approved</h2>
		<table class="w-full text-left text-sm" data-denied>
			<thead class="text-xs uppercase tracking-wide text-gray-500 dark:text-neutral-400">
				<tr><th class="py-2">Member</th><th>GitHub</th><th>Denied</th><th>Reason</th><th></th></tr>
			</thead>
			<tbody>
				{#each data.denied as d (d.memberId)}
					<tr class="border-t border-gray-100 dark:border-white/10">
						<td class="py-2">
							<a
								class="text-blue-700 hover:underline dark:text-blue-400"
								href={`../members/${d.ref}`}
							>
								{d.name}
							</a>
						</td>
						<td class="font-mono">{d.login ?? ''}</td>
						<td>{d.decidedAt ? day(d.decidedAt) : ''}</td>
						<td>{d.reason ?? ''}</td>
						<td>
							{#if d.relinked}
								<span class="text-gray-500">Linked a different account since</span>
							{:else}
								<form method="POST" action="?/approve" use:enhance>
									<input type="hidden" name="memberId" value={d.memberId} />
									<input type="hidden" name="requestId" value={d.requestId} />
									<input type="hidden" name="githubUserId" value={d.githubUserId} />
									<button type="submit" class={BUTTON}>Approve</button>
								</form>
							{/if}
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}

	<h2 class="text-lg font-semibold">Members with access</h2>
	<table class="w-full text-left text-sm">
		<thead class="text-xs uppercase tracking-wide text-gray-500 dark:text-neutral-400">
			<tr><th class="py-2">Member</th><th>GitHub</th><th>Repo access</th><th></th></tr>
		</thead>
		<tbody>
			{#each data.members as m (m.id)}
				<tr class="border-t border-gray-100 dark:border-white/10">
					<td class="py-2">{m.name}</td>
					<td class="font-mono">{m.login ?? ''}</td>
					<td>
						{m.state && m.wanted === false
							? 'Being removed'
							: m.state
								? STATE[m.state]
								: m.unmanaged
									? 'Not managed by sync'
									: 'Not invited yet'}
						{#if !m.state && m.unmanaged}
							<a
								class="ml-1 text-blue-700 hover:underline dark:text-blue-400"
								href={`https://github.com/${data.repo}/settings/access`}
								rel="noopener noreferrer"
							>
								Manage on GitHub
							</a>
						{/if}
					</td>
					<td>
						{#if m.wanted || m.state}
							<form method="POST" action="?/remove" use:enhance>
								<input type="hidden" name="memberId" value={m.id} />
								<input type="hidden" name="githubUserId" value={m.githubUserId ?? ''} />
								<input type="hidden" name="requestId" value={m.requestId ?? ''} />
								<button type="submit" class={BUTTON}>Remove access</button>
							</form>
						{/if}
					</td>
				</tr>
			{:else}
				<tr>
					<td colspan="4" class="py-2 text-gray-500">No member has access or an approval.</td>
				</tr>
			{/each}
		</tbody>
	</table>

	<h2 class="text-lg font-semibold">Blocks</h2>
	<p class="text-sm text-gray-500 dark:text-neutral-400">
		A block unlinks the member or the GitHub account, removes the request, and the next sync revokes
		the access. Neither can be linked here again until unblocked. Unblocking restores nothing.
	</p>
	<div class="flex flex-wrap gap-6">
		<form
			method="POST"
			action="?/block"
			use:enhance
			class="flex flex-wrap items-center gap-2"
			data-block-member
		>
			<select
				name="memberId"
				required
				class="rounded-md border border-gray-300 px-2 py-1 text-sm dark:border-neutral-600 dark:bg-neutral-900"
			>
				<option value="">Choose a member</option>
				{#each data.roster as m (m.id)}
					<option value={m.id}>{m.name || m.id}</option>
				{/each}
			</select>
			<input
				name="reason"
				maxlength="500"
				placeholder="Reason (optional)"
				class="rounded-md border border-gray-300 px-2 py-1 text-sm dark:border-neutral-600 dark:bg-neutral-900"
			/>
			<button type="submit" class={BUTTON}>Block member</button>
		</form>
		<form
			method="POST"
			action="?/block"
			use:enhance
			class="flex flex-wrap items-center gap-2"
			data-block-login
		>
			<input
				name="login"
				required
				placeholder="GitHub login"
				class="rounded-md border border-gray-300 px-2 py-1 font-mono text-sm dark:border-neutral-600 dark:bg-neutral-900"
			/>
			<input
				name="reason"
				maxlength="500"
				placeholder="Reason (optional)"
				class="rounded-md border border-gray-300 px-2 py-1 text-sm dark:border-neutral-600 dark:bg-neutral-900"
			/>
			<button type="submit" class={BUTTON}>Block GitHub account</button>
		</form>
	</div>
	<table class="w-full text-left text-sm" data-blocks>
		<thead class="text-xs uppercase tracking-wide text-gray-500 dark:text-neutral-400">
			<tr>
				<th class="py-2">Blocked</th><th>GitHub</th><th>Reason</th><th>By</th><th>When</th><th></th>
			</tr>
		</thead>
		<tbody>
			{#each data.blocks as b (b.id)}
				<tr class="border-t border-gray-100 dark:border-white/10">
					<td class="py-2">
						{b.memberId ? `Member ${b.memberName ?? b.memberId}` : `GitHub id ${b.githubUserId}`}
					</td>
					<td class="font-mono">{b.login ?? ''}</td>
					<td>{b.reason ?? ''}</td>
					<td>{b.blockedBy}</td>
					<td><time datetime={b.blockedAt}>{day(b.blockedAt)}</time></td>
					<td>
						<form method="POST" action="?/unblock" use:enhance>
							<input type="hidden" name="blockId" value={b.id} />
							<button type="submit" class={BUTTON}>Unblock</button>
						</form>
					</td>
				</tr>
			{:else}
				<tr><td colspan="6" class="py-2 text-gray-500">Nothing is blocked.</td></tr>
			{/each}
		</tbody>
	</table>
</section>
