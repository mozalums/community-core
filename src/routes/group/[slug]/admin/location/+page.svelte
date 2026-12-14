<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { tick, untrack } from 'svelte';
	import PlacePicker from '$lib/components/PlacePicker.svelte';
	import {
		NEARBY_FIELDS,
		nearbyPreviewLine,
		parseNearby,
		type NearbyFormValues,
		type NearbyNumberField
	} from '$lib/nearby';
	import type { ActionData, PageData } from './$types';

	const { data, form }: { data: PageData; form: ActionData } = $props();

	type Place = { id: number; label: string; population: number };

	// The form is the page's own state from first render, so the preview
	// follows every edit before it is saved. A new answer from the server
	// (a save, a refusal, a no-JavaScript preview) replaces it.
	const sourceValues = (): NearbyFormValues => ({ ...(form?.values ?? data.values) });
	const sourcePlace = (): Place | null =>
		form && 'place' in form ? ((form.place as Place | null) ?? null) : null;
	// The query a no-JavaScript preview found no place for. Like the line,
	// it belongs to the text in the city input, so any edit there retires it.
	const sourceMissed = (): string | null =>
		form && 'previewed' in form && !sourcePlace() && 'city' in form && form.city
			? String(form.city)
			: null;
	let v = $state(sourceValues());
	let place = $state<Place | null>(sourcePlace());
	let missed = $state<string | null>(sourceMissed());
	// Counts population requests, so only the answer to the latest one, for
	// the city still picked, sets the preview.
	let asked = 0;
	// Counts edits to anything in the form and every enhanced submission. An
	// action response owns the form only if this has not moved since its
	// request began; otherwise it answers values the admin has since changed.
	let generation = 0;
	const edited = () => generation++;
	// True while a stale Save response is applied: the save happened, so the
	// page takes its status and refreshed data, but not its form state.
	let holding = false;
	// The response the picker was last built from. It moves only with an
	// adopted response, so a held one neither remounts nor re-seeds it.
	let shown = $state.raw(form);
	// The first run only notes what the state was built from; any later one
	// means the server answered, and its values replace the form's. A new
	// action response also replaces the picker (remounted below, keyed on the
	// response) and with it the preview's place, and drops any population
	// answer still in flight: the line only ever describes the city the
	// picker holds, so the two change together or not at all.
	let primed = false;
	let answered: unknown;
	$effect(() => {
		const f = form;
		void data.values;
		untrack(() => {
			if (primed && !holding) {
				v = sourceValues();
				if (f !== answered) {
					asked++;
					place = sourcePlace();
					missed = sourceMissed();
					shown = f;
				}
			}
			answered = f;
			primed = true;
		});
	});

	// What the picker starts from: the server's last answer, never the live
	// pick, so typing over a pick does not reset the text being typed.
	const city = $derived(shown && 'city' in shown ? String(shown.city ?? '') : '');
	const pickerPlace = $derived.by(() => {
		const p = shown && 'place' in shown ? (shown.place as Place | null) : null;
		return p ? { id: p.id, label: p.label } : null;
	});
	const parsed = $derived(parseNearby(v));
	const line = $derived(
		place && parsed.settings ? nearbyPreviewLine(place, parsed.settings) : null
	);

	let formEl = $state<HTMLFormElement | null>(null);
	let saving = $state(false);

	// A pick asks the preview action for the place's population once; the
	// radius is then computed here from whatever the form holds.
	async function onpick(p: { id: number; label: string } | null) {
		edited();
		const n = ++asked;
		if (!p || !formEl) {
			place = null;
			return;
		}
		const body = new FormData(formEl);
		body.set('city', p.label);
		body.set('city:place', String(p.id));
		try {
			const res = await fetch('?/preview', {
				method: 'POST',
				body,
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' }
			});
			const result = deserialize(await res.text());
			if (n !== asked) return;
			if ((result.type === 'success' || result.type === 'failure') && result.data?.place) {
				place = result.data.place as Place;
			}
		} catch {
			// No preview; the settings still save.
		}
	}

	// Any edit to the city text, picked or not, retires every answer about
	// the previous text: the line, a no-match message and a population
	// request still in flight.
	function onedit() {
		asked++;
		place = null;
		missed = null;
	}

	const number = (k: NearbyNumberField) => ({
		name: NEARBY_FIELDS[k].name,
		value: v[k],
		oninput: (e: Event & { currentTarget: HTMLInputElement }) => (v[k] = e.currentTarget.value),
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

	<form
		method="POST"
		action="?/save"
		bind:this={formEl}
		oninput={edited}
		onchange={edited}
		use:enhance={({ action }) => {
			const save = action.search === '?/save';
			if (save) saving = true;
			const mine = ++generation;
			return async ({ update }) => {
				const current = mine === generation;
				// A stale Preview wrote nothing, so it is dropped whole.
				if (current || save) {
					holding = !current;
					try {
						await update({ reset: false });
						await tick();
					} finally {
						holding = false;
					}
				}
				if (save) saving = false;
			};
		}}
		class="space-y-5"
	>
		<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
			<input
				type="checkbox"
				name="enabled"
				bind:checked={v.enabled}
				class="rounded border-gray-300 text-accent focus:ring-accent dark:border-neutral-600"
			/>
			Include members in nearby cities
		</label>

		<fieldset class="space-y-3">
			<legend class="text-sm font-medium text-gray-700 dark:text-neutral-300">Radius</legend>

			<div class="space-y-2">
				<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input
						type="radio"
						name="mode"
						value="single"
						checked={!v.scaled}
						onchange={() => (v.scaled = false)}
						class={radioCls}
					/>
					Same radius for every city
				</label>
				<label class="ml-6 flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input type="number" min="1" max="200" step="1" {...number('km')} class={inputCls} />
					km
				</label>
			</div>

			<div class="space-y-2">
				<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-neutral-300">
					<input
						type="radio"
						name="mode"
						value="scaled"
						checked={v.scaled}
						onchange={() => (v.scaled = true)}
						class={radioCls}
					/>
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
			<div class="flex items-start gap-2">
				<div class="w-72" oninput={onedit}>
					{#key shown}
						<PlacePicker
							id="preview-city"
							name="city"
							label="City"
							value={city}
							place={pickerPlace}
							endpoint={`/group/${data.group.slug}/places`}
							{onpick}
							class="w-full rounded-md border-gray-300 bg-white text-sm text-black shadow-sm focus:border-accent focus:ring-accent dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
						/>
					{/key}
				</div>
				<button
					type="submit"
					formaction="?/preview"
					class="rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-neutral-600"
				>
					Preview
				</button>
			</div>
			<p class="text-sm" aria-live="polite" data-preview-line>
				{#if line}
					{line}
				{:else if place && parsed.problem}
					{parsed.problem.message}
				{:else if missed}
					No place on the list matches “{missed}”.
				{/if}
			</p>
		</div>

		<button
			type="submit"
			disabled={saving}
			class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-contrast shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
		>
			{saving ? 'Saving…' : 'Save'}
		</button>
	</form>
</section>
