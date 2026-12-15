<script lang="ts">
	import { enhance } from '$app/forms';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { PageData, ActionData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();

	let pending = $state<string | null>(null);
	const track =
		(key: string): SubmitFunction =>
		() => {
			pending = key;
			return async ({ update }) => {
				// The create form resets so the name field is empty for the next one;
				// the plaintext lives in `form`, which the reset does not touch.
				await update();
				pending = null;
			};
		};

	const date = (d: Date | string | null) => (d ? new Date(d).toLocaleDateString() : 'Never');
	const level = (scopes: string[]) => (scopes.includes('write') ? 'Read-write' : 'Read-only');
	const who = (subject: string | null) => (subject ?? 'unknown').replace(/^email:/, '');
	const created = $derived(form && 'created' in form ? form.created : null);
	const error = $derived(form && 'error' in form ? form.error : null);
	const message = $derived(form && 'message' in form ? form.message : null);
</script>

<svelte:head>
	<title>API tokens — {data.group.name}</title>
</svelte:head>

<section class="space-y-4">
	<div class="flex items-baseline justify-between">
		<h1 class="text-2xl font-bold">API tokens</h1>
		<span class="text-sm text-gray-500 dark:text-neutral-400">{data.tokens.length} tokens</span>
	</div>

	{#if error}
		<p class="rounded-md bg-red-50 p-3 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-300">
			{error}
		</p>
	{:else if message}
		<p
			class="rounded-md bg-gray-50 p-3 text-sm text-gray-700 dark:bg-white/5 dark:text-neutral-300"
		>
			{message}
		</p>
	{/if}

	{#if created}
		<div
			class="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-700 dark:bg-amber-950/30"
		>
			<p class="font-medium">Token “{created.name}” created. Copy it now: it is not shown again.</p>
			<div class="flex items-center gap-2">
				<code class="min-w-0 flex-1 select-all break-all rounded bg-white p-2 dark:bg-neutral-900">
					{created.plaintext}
				</code>
				<CopyButton text={created.plaintext} label="Copy token" />
			</div>
		</div>
	{/if}

	<form
		method="POST"
		action="?/create"
		use:enhance={track('create')}
		class="flex flex-wrap items-end gap-2"
	>
		<label class="min-w-64 flex-1 text-sm">
			<span class="block text-gray-500 dark:text-neutral-400">Name</span>
			<input
				name="name"
				required
				maxlength="100"
				autocomplete="off"
				placeholder="Membership bot"
				class="w-full rounded-md border-gray-300 text-sm dark:border-neutral-600 dark:bg-neutral-900"
			/>
		</label>
		<label class="text-sm">
			<span class="block text-gray-500 dark:text-neutral-400">Access</span>
			<select
				name="level"
				class="rounded-md border-gray-300 text-sm dark:border-neutral-600 dark:bg-neutral-900"
			>
				<option value="read">Read-only</option>
				<option value="read-write">Read-write</option>
			</select>
		</label>
		<button
			disabled={pending !== null}
			class="inline-flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-white"
		>
			{#if pending === 'create'}<Spinner />{/if}
			Create token
		</button>
	</form>
	<p class="text-sm text-gray-500 dark:text-neutral-400">
		A token reaches this group's member directory and membership requests through
		<code>/api/v1/groups/{data.group.slug}/</code>, sent as <code>Authorization: Bearer</code>. A
		read-only token lists members and requests; a read-write token can also approve and deny
		requests. No token can manage admins, tokens, the roster import, the landing page, repo access
		or the audit trail. Revoking a token refuses its next request.
	</p>

	{#if data.tokens.length === 0}
		<p
			class="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-500 dark:border-white/10 dark:bg-neutral-900 dark:text-neutral-400"
		>
			No API tokens for this group.
		</p>
	{:else}
		<ul
			class="divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white dark:divide-white/10 dark:border-white/10 dark:bg-neutral-900"
		>
			{#each data.tokens as t (t.id)}
				<li class="flex items-center justify-between gap-4 p-4">
					<div class="min-w-0">
						<p class="truncate font-medium">
							{t.name}
							{#if t.revokedAt}
								<span
									class="ml-1 rounded bg-gray-100 px-1.5 py-0.5 text-xs font-normal text-gray-600 dark:bg-white/10 dark:text-neutral-300"
								>
									Revoked {date(t.revokedAt)}
								</span>
							{/if}
						</p>
						<p class="text-xs text-gray-500 dark:text-neutral-400">
							{level(t.scopes)} · Created {date(t.createdAt)} by {who(t.createdBy)} · Last used {date(
								t.lastUsedAt
							)}
						</p>
					</div>
					{#if !t.revokedAt}
						<form method="POST" action="?/revoke" use:enhance={track(`revoke:${t.id}`)}>
							<input type="hidden" name="id" value={t.id} />
							<button
								disabled={pending !== null}
								class="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-white/5"
							>
								{#if pending === `revoke:${t.id}`}<Spinner />{/if}
								Revoke
							</button>
						</form>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</section>
