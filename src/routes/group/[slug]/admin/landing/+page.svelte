<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/stores';
	import { groupBase } from '$lib/group-nav';
	import type { PageData, ActionData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();
	// Preview links to /home (not /) so the admin — who is signed in — can actually
	// see the landing; "/" would redirect them to the directory.
	const base = $derived(groupBase($page.url.pathname, data.group.slug));

	const value = $derived(form?.md ?? data.md);
	const preview = $derived(form?.preview ?? data.preview);
	let saving = $state(false);

	const showcase = $derived(
		form?.showcaseValues ?? {
			enabled: data.showcase.enabled,
			max: data.showcase.max === null ? '' : String(data.showcase.max),
			random: data.showcase.random
		}
	);
	let savingShowcase = $state(false);
</script>

<section class="space-y-6">
	<div class="flex items-baseline justify-between">
		<h1 class="text-2xl font-bold">Landing page</h1>
		<a
			class="text-sm text-link hover:underline"
			href={`${base}/home`}>View public page &rarr;</a
		>
	</div>

	{#if form?.error}
		<p class="rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">
			{form.error}
		</p>
	{:else if form?.saved}
		<p
			class="rounded-md border border-accent p-3 text-sm"
		>
			Saved. Preview below reflects the saved copy.
		</p>
	{/if}

	<div class="grid gap-6 md:grid-cols-2">
		<form
			method="POST"
			action="?/markdown"
			use:enhance={() => {
				saving = true;
				return async ({ update }) => {
					await update();
					saving = false;
				};
			}}
			class="space-y-3"
		>
			<label class="block text-sm text-gray-700 dark:text-neutral-300">
				Markdown
				<textarea
					name="md"
					rows="20"
					class="mt-1 w-full rounded-md border-gray-300 bg-white font-mono text-sm text-black shadow-sm focus:border-accent focus:ring-accent dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
					>{value}</textarea
				>
			</label>
			<button
				type="submit"
				disabled={saving}
				class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-contrast shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
			>
				{saving ? 'Saving…' : 'Save'}
			</button>
		</form>

		<div>
			<p class="mb-1 text-sm text-gray-700 dark:text-neutral-300">Preview (saved copy)</p>
			<div
				class="prose max-w-none rounded-md border border-gray-200 bg-white p-4 dark:prose-invert prose-headings:text-gray-900 prose-a:text-link dark:border-white/10 dark:bg-neutral-900 dark:prose-headings:text-neutral-100"
			>
				{#if preview}
					{@html preview}
				{:else}
					<p class="text-gray-400 dark:text-neutral-500">
						Nothing yet — the default intro shows on the public page.
					</p>
				{/if}
			</div>
		</div>
	</div>

	<form
		method="POST"
		action="?/showcase"
		use:enhance={() => {
			savingShowcase = true;
			return async ({ update }) => {
				await update({ reset: false });
				savingShowcase = false;
			};
		}}
		class="space-y-3 border-t border-gray-200 pt-6 dark:border-white/10"
		aria-labelledby="showcase-heading"
	>
		<h2 id="showcase-heading" class="text-lg font-semibold">Member showcase</h2>

		{#if form?.showcaseError}
			<p
				class="rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
			>
				{form.showcaseError}
			</p>
		{:else if form?.showcaseSaved}
			<p class="rounded-md border border-accent p-3 text-sm">Saved.</p>
		{/if}

		<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
			<input
				type="checkbox"
				name="enabled"
				checked={showcase.enabled}
				class="rounded border-gray-300 text-accent focus:ring-accent dark:border-neutral-600"
			/>
			Show members on the public homepage
		</label>

		<label class="block text-sm text-gray-700 dark:text-neutral-300">
			Maximum members shown
			<input
				type="number"
				name="max"
				min="1"
				max="500"
				step="1"
				value={showcase.max}
				placeholder="No limit"
				aria-describedby="showcase-max-hint"
				class="mt-1 block w-32 rounded-md border-gray-300 bg-white text-sm text-black shadow-sm focus:border-accent focus:ring-accent dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
			/>
		</label>
		<p id="showcase-max-hint" class="text-xs text-gray-500 dark:text-neutral-400">
			Blank for no limit, or 1 to 500. {data.optedIn}
			{data.optedIn === 1 ? 'member has' : 'members have'} opted in.
		</p>

		<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
			<input
				type="checkbox"
				name="random"
				checked={showcase.random}
				class="rounded border-gray-300 text-accent focus:ring-accent dark:border-neutral-600"
			/>
			Show a random selection on each visit
		</label>

		<button
			type="submit"
			disabled={savingShowcase}
			class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-contrast shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
		>
			{savingShowcase ? 'Saving…' : 'Save showcase'}
		</button>
	</form>
</section>
