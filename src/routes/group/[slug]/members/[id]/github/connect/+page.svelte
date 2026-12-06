<script lang="ts">
	import type { ActionData, PageData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head>
	<title>Connect GitHub</title>
</svelte:head>

<section
	class="mx-auto max-w-lg space-y-4 rounded-xl border border-gray-200 bg-white p-6 shadow-sm dark:border-white/10 dark:bg-neutral-900"
>
	<h1 class="text-xl font-bold">Connect GitHub</h1>
	{#if form?.refusal}
		<p role="alert" class="text-sm text-red-600 dark:text-red-400">{form.refusal}</p>
	{/if}
	<p class="text-sm text-gray-600 dark:text-neutral-400">
		{data.login ? `Connected as ${data.login}.` : 'Not connected.'}
		GitHub asks you to sign in and approve; this site reads your account's id and login and nothing else.
	</p>
	<form method="POST">
		<button
			type="submit"
			class="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-white/5"
		>
			{data.login ? 'Reconnect GitHub' : 'Connect GitHub'}
		</button>
	</form>
	<p class="text-sm"><a class="underline" href={data.editHref}>Back to your profile</a></p>
</section>
