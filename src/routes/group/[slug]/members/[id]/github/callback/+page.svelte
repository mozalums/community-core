<script lang="ts">
	import type { PageData } from './$types';

	const { data }: { data: PageData } = $props();
</script>

<svelte:head>
	<title>GitHub not connected</title>
</svelte:head>

<section
	class="mx-auto max-w-lg space-y-4 rounded-xl border border-gray-200 bg-white p-6 shadow-sm dark:border-white/10 dark:bg-neutral-900"
>
	<h1 class="text-xl font-bold">GitHub not connected</h1>
	<p role="alert" class="text-sm text-gray-700 dark:text-neutral-300">{data.refusal}</p>
	{#if data.editHref}
		<p class="text-sm"><a class="underline" href={data.editHref}>Back to your profile</a></p>
	{/if}
</section>
