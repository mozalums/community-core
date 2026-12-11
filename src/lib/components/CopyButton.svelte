<script lang="ts">
	import { onDestroy } from 'svelte';

	const { text, label }: { text: string; label: string } = $props();

	const REVERT_MS = 1500;
	let copied = $state(false);
	let status = $state('');
	let timer: ReturnType<typeof setTimeout> | undefined;
	let alive = true;

	function stopTimer() {
		clearTimeout(timer);
		timer = undefined;
	}

	// navigator.clipboard is undefined on an insecure origin, so the lookup
	// itself sits inside the try with the write.
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			if (!alive) return;
			stopTimer();
			copied = false;
			status = 'Copy failed, select the text instead';
			return;
		}
		if (!alive) return;
		stopTimer();
		copied = true;
		status = 'Copied';
		timer = setTimeout(() => {
			timer = undefined;
			copied = false;
			status = '';
		}, REVERT_MS);
	}

	onDestroy(() => {
		alive = false;
		stopTimer();
	});
</script>

<!-- Heroicons (mini, 20×20): document-duplicate, and check while the copy is confirmed. -->
<span class="inline-flex align-middle">
	<button
		type="button"
		aria-label={label}
		title={label}
		onclick={copy}
		class="ml-1 inline-flex rounded p-0.5 text-gray-400 transition hover:text-gray-600 dark:text-neutral-500 dark:hover:text-neutral-300"
	>
		{#if copied}
			<svg
				viewBox="0 0 20 20"
				fill="currentColor"
				class="size-4 shrink-0"
				aria-hidden="true"
				data-glyph="check"
			>
				<path
					fill-rule="evenodd"
					d="M16.704 4.153a.75.75 0 0 1 .143 1.052l-8 10.5a.75.75 0 0 1-1.127.075l-4.5-4.5a.75.75 0 0 1 1.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 0 1 1.05-.143Z"
					clip-rule="evenodd"
				/>
			</svg>
		{:else}
			<svg
				viewBox="0 0 20 20"
				fill="currentColor"
				class="size-4 shrink-0"
				aria-hidden="true"
				data-glyph="document-duplicate"
			>
				<path
					d="M7 3.5A1.5 1.5 0 0 1 8.5 2h3.879a1.5 1.5 0 0 1 1.06.44l3.122 3.12A1.5 1.5 0 0 1 17 6.622V12.5a1.5 1.5 0 0 1-1.5 1.5h-1v-3.379a3 3 0 0 0-.879-2.121L10.5 5.379A3 3 0 0 0 8.379 4.5H7v-1Z"
				/>
				<path
					d="M4.5 6A1.5 1.5 0 0 0 3 7.5v9A1.5 1.5 0 0 0 4.5 18h7a1.5 1.5 0 0 0 1.5-1.5v-5.879a1.5 1.5 0 0 0-.44-1.06L9.44 6.439A1.5 1.5 0 0 0 8.378 6H4.5Z"
				/>
			</svg>
		{/if}
	</button><span class="sr-only" aria-live="polite">{status}</span>
</span>
