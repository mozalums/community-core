<script lang="ts">
	import { NEARBY_FIELDS, type NearbyFormValues, type NearbyNumberField } from '$lib/nearby';
	import type { ActionData, PageData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();

	// Everything shown comes from the last server answer: the saved values on
	// load, the posted ones after a preview or a refusal. Only a preview answer
	// carries lines, so only a preview can say a city matched nothing.
	const v = $derived<NearbyFormValues>(form?.values ?? data.values);
	const lines = $derived(form && 'lines' in form ? form.lines : null);
	const city = $derived(form && 'city' in form ? String(form.city ?? '') : '');

	const number = (k: NearbyNumberField) => ({
		name: NEARBY_FIELDS[k].name,
		value: v[k],
		'aria-invalid': form?.field === NEARBY_FIELDS[k].name ? ('true' as const) : undefined
	});

	const inputCls =
		'w-28 rounded-md border-gray-300 bg-white text-sm text-black shadow-sm focus:border-accent focus:ring-accent dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100';
	const radioCls = 'border-gray-300 text-accent focus:ring-accent dark:border-neutral-600';
</script>

<section class="space-y-6">
	<h1 class="text-2xl font-bold">Location search</h1>
	<p class="text-sm text-gray-600 dark:text-neutral-400">
		A directory search for a city's whole name also finds members linked to places around it.
	</p>

	{#if form?.error}
		<p
			class="rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
			role="alert"
		>
			{form.error}
		</p>
	{:else if form && 'saved' in form && form.saved}
		<p class="rounded-md border border-accent p-3 text-sm">Saved.</p>
	{/if}

	<form method="POST" class="space-y-5">
		<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
			<input
				type="checkbox"
				name="enabled"
				checked={v.enabled}
				class="rounded border-gray-300 text-accent focus:ring-accent dark:border-neutral-600"
			/>
			Include members in nearby cities
		</label>

		<fieldset class="space-y-3">
			<legend class="text-sm font-medium text-gray-700 dark:text-neutral-300">Radius</legend>

			<div class="space-y-2">
				<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input type="radio" name="mode" value="single" checked={!v.scaled} class={radioCls} />
					Same radius for every city
				</label>
				<label class="ml-6 flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input type="number" min="1" max="200" step="1" {...number('km')} class={inputCls} />
					km
				</label>
			</div>

			<div class="space-y-2">
				<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input type="radio" name="mode" value="scaled" checked={v.scaled} class={radioCls} />
					Scale by city population
				</label>
				<div class="ml-6 space-y-2 text-sm text-gray-700 dark:text-neutral-300">
					<p class="flex flex-wrap items-center gap-2">
						<label class="flex items-center gap-2">
							Population under
							<input type="number" min="1" step="1" {...number('tier1Pop')} class={inputCls} />
						</label>:
						<label class="flex items-center gap-2">
							<input
								type="number"
								min="1"
								max="200"
								step="1"
								{...number('tier1Km')}
								class={inputCls}
							/>
							km
						</label>
					</p>
					<p class="flex flex-wrap items-center gap-2">
						<label class="flex items-center gap-2">
							Population under
							<input type="number" min="1" step="1" {...number('tier2Pop')} class={inputCls} />
						</label>:
						<label class="flex items-center gap-2">
							<input
								type="number"
								min="1"
								max="200"
								step="1"
								{...number('tier2Km')}
								class={inputCls}
							/>
							km
						</label>
					</p>
					<p class="flex flex-wrap items-center gap-2">
						<label class="flex items-center gap-2">
							Larger cities:
							<input
								type="number"
								min="1"
								max="200"
								step="1"
								{...number('tier3Km')}
								class={inputCls}
							/>
							km
						</label>
					</p>
				</div>
			</div>
		</fieldset>

		<div
			class="space-y-2 rounded-md border border-gray-200 p-4 dark:border-white/10"
			aria-labelledby="preview-heading"
			role="group"
		>
			<h2 id="preview-heading" class="text-sm font-medium text-gray-700 dark:text-neutral-300">
				Preview
			</h2>
			<label for="preview-city" class="block text-sm text-gray-700 dark:text-neutral-300">
				City
			</label>
			<input
				id="preview-city"
				name="city"
				type="text"
				value={city}
				class="w-72 rounded-md border-gray-300 bg-white text-sm text-black shadow-sm focus:border-accent focus:ring-accent dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
			/>
			<p class="text-xs text-gray-400 dark:text-neutral-500">
				Places: <a
					href="https://www.geonames.org/"
					rel="noreferrer"
					class="underline hover:text-gray-600 dark:hover:text-neutral-300"
				>
					GeoNames
				</a>
			</p>
			<ul class="space-y-1 text-sm" data-preview-lines>
				{#each lines ?? [] as line, i (i)}
					<li>{line}</li>
				{/each}
				{#if lines && city && lines.length === 0}
					<li>No place matches “{city}”</li>
				{/if}
			</ul>
		</div>

		<div class="flex gap-3">
			<button
				type="submit"
				formaction="?/preview"
				class="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 shadow-sm transition hover:bg-gray-50 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800"
			>
				Preview
			</button>
			<button
				type="submit"
				formaction="?/save"
				class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-contrast shadow-sm transition hover:opacity-90"
			>
				Save
			</button>
		</div>
	</form>
</section>
