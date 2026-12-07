<script lang="ts">
	import { enhance } from '$app/forms';
	import type { ActionData, PageData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();
	const STATE = { invited: 'Invited', granted: 'Collaborator' } as const;
</script>

<section class="space-y-6">
	<h1 class="text-2xl font-bold tracking-tight">Repo access</h1>
	<p class="text-sm text-gray-500 dark:text-neutral-400">
		Members with a linked GitHub account are invited to
		<a
			class="font-mono text-blue-700 hover:underline dark:text-blue-400"
			href={`https://github.com/${data.repo}`}
			rel="noopener noreferrer"
		>
			{data.repo}
		</a>
		with <span class="font-mono">{data.permission}</span> permission, and removed when they leave. Collaborators
		added on GitHub by hand are never changed.
	</p>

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
	{#if form?.error}
		<p class="text-sm text-red-700 dark:text-red-400" role="alert">{form.error}</p>
	{:else if form?.message}
		<p class="text-sm text-gray-700 dark:text-neutral-300" role="status">{form.message}</p>
	{/if}

	<table class="w-full text-left text-sm">
		<thead class="text-xs uppercase tracking-wide text-gray-500 dark:text-neutral-400">
			<tr><th class="py-2">Member</th><th>GitHub</th><th>Repo access</th></tr>
		</thead>
		<tbody>
			{#each data.members as m (m.id)}
				<tr class="border-t border-gray-100 dark:border-white/10">
					<td class="py-2">{m.name}</td>
					<td class="font-mono">{m.login ?? ''}</td>
					<td>
						{m.state
							? STATE[m.state]
							: m.unmanaged
								? 'Not managed here: had access this sync did not grant'
								: 'Not invited yet'}
					</td>
				</tr>
			{:else}
				<tr>
					<td colspan="3" class="py-2 text-gray-500">No member has linked a GitHub account.</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>
