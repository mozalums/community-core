<!-- A type-ahead over the place gazetteer (WAI-ARIA 1.2 combobox, list
     autocomplete), with Combobox.svelte's roles and keys. The server renders a
     plain text input under the field's name, so without JavaScript the member
     types a city and the server links it where the text names one place. Once
     mounted, a pick posts its id in a hidden `<name>:place` input beside the
     visible label; typing clears it, so text the member edited is never saved
     under a place they did not choose. Unlike Combobox, Escape and leaving the
     box keep what was typed: a town missing from the list is still an answer.
     Suggestions belong to the text and the member they were asked for: an
     edit, a pick, Escape, leaving the box or new props from the page drop them
     and ignore any answer still in flight, so none can be picked for text it
     was not asked about. -->
<script lang="ts">
	import { onMount, untrack } from 'svelte';

	type Place = { id: number; label: string };

	const {
		id,
		name,
		label,
		value = '',
		place = null,
		endpoint,
		required = false,
		class: cls = '',
		onpick
	}: {
		id: string;
		name: string;
		/** The field's name for the popup; the input takes its own from the page's <label>. */
		label: string;
		/** The stored city text. */
		value?: string;
		/** The member's linked place, shown by its label. */
		place?: Place | null;
		endpoint: string;
		required?: boolean;
		class?: string;
		/** Called with the place picked, and with null once typing drops a pick. */
		onpick?: (p: Place | null) => void;
	} = $props();

	const DEBOUNCE_MS = 200;

	let enhanced = $state(false);
	let text = $state('');
	let chosen = $state<number | null>(null);
	let results = $state<Place[]>([]);
	let open = $state(false);
	let active = $state(-1);
	let fallback = $state<HTMLInputElement | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Answers can arrive out of order; only the latest request's is shown.
	let asked = 0;

	// The props this picker last took its text and pick from. The page can
	// hand a mounted picker a changed city, or the same one again in a new
	// object; only a different value resets what the member is editing. A
	// different member is the page's to handle: it remounts the picker, since
	// two members can store the same city.
	let context: string | undefined;

	$effect(() => {
		const v = value;
		const p = place;
		const key = JSON.stringify([v, p?.id ?? null, p?.label ?? null]);
		untrack(() => {
			if (key === context) return;
			const first = context === undefined;
			context = key;
			retire();
			// On mount, what the plain input holds, in case the member typed
			// before hydration.
			const typed = first ? (fallback?.value ?? v) : v;
			chosen = p && typed === v ? p.id : null;
			text = chosen !== null && p ? p.label : typed;
			enhanced = true;
		});
	});

	onMount(() => () => clearTimeout(timer));

	const listId = $derived(`${id}-list`);
	const optId = (i: number) => `${id}-opt-${i}`;

	async function lookup(q: string) {
		const n = ++asked;
		let found: Place[] = [];
		try {
			const res = await fetch(`${endpoint}?q=${encodeURIComponent(q)}`, {
				headers: { accept: 'application/json' }
			});
			if (res.ok) found = await res.json();
		} catch {
			// No suggestions; the member's text still saves.
		}
		if (n !== asked) return;
		results = found;
		open = found.length > 0;
		active = found.length ? 0 : -1;
	}

	// Drops the suggestions, the pending lookup and any answer in flight.
	function retire() {
		asked++;
		clearTimeout(timer);
		timer = undefined;
		results = [];
		open = false;
		active = -1;
	}

	function oninput(e: Event & { currentTarget: HTMLInputElement }) {
		text = e.currentTarget.value;
		if (chosen !== null) onpick?.(null);
		chosen = null;
		retire();
		const q = text.trim();
		if (q) timer = setTimeout(() => lookup(q), DEBOUNCE_MS);
	}

	function pick(p: Place) {
		chosen = p.id;
		text = p.label;
		retire();
		onpick?.(p);
	}

	const close = retire;

	function onkeydown(e: KeyboardEvent) {
		const last = results.length - 1;
		switch (e.key) {
			case 'ArrowDown':
				if (!open) {
					if (!results.length) return;
					open = true;
					active = 0;
				} else active = Math.min(active + 1, last);
				break;
			case 'ArrowUp':
				if (!open) {
					if (!results.length) return;
					open = true;
					active = last;
				} else active = Math.max(active - 1, Math.min(0, last));
				break;
			case 'Home':
				if (!open) return;
				active = last >= 0 ? 0 : -1;
				break;
			case 'End':
				if (!open) return;
				active = last;
				break;
			case 'Enter':
				if (!open) return;
				if (active >= 0 && active <= last) pick(results[active]);
				else close();
				break;
			case 'Escape': {
				// A lookup still waiting on its timer or its answer is retired
				// too, so the list cannot open after the member dismissed it.
				const wasOpen = open;
				close();
				if (!wasOpen) return;
				break;
			}
			default:
				return;
		}
		e.preventDefault();
	}

	$effect(() => {
		if (open && active >= 0)
			document.getElementById(optId(active))?.scrollIntoView({ block: 'nearest' });
	});
</script>

{#if enhanced}
	<div class="relative">
		{#if chosen !== null}<input type="hidden" name={`${name}:place`} value={chosen} />{/if}
		<input
			{id}
			{name}
			type="text"
			role="combobox"
			autocomplete="off"
			spellcheck="false"
			aria-autocomplete="list"
			aria-expanded={open}
			aria-controls={listId}
			aria-activedescendant={open && active >= 0 ? optId(active) : undefined}
			{required}
			value={text}
			{oninput}
			onblur={close}
			{onkeydown}
			class={cls}
		/>
		<ul
			id={listId}
			role="listbox"
			aria-label={label}
			hidden={!open}
			class="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md border border-gray-300 bg-white py-1 text-sm text-black shadow-lg dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
		>
			{#each results as p, i (p.id)}
				<!-- As in Combobox: the pick is on click, mousedown only keeps focus. -->
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<li
					id={optId(i)}
					role="option"
					aria-selected={i === active}
					onmousedown={(e) => e.preventDefault()}
					onclick={() => pick(p)}
					class="cursor-default px-3 py-1.5 {i === active ? 'bg-gray-100 dark:bg-neutral-700' : ''}"
				>
					{p.label}
				</li>
			{/each}
		</ul>
	</div>
{:else}
	<input bind:this={fallback} {id} {name} type="text" {required} {value} class={cls} />
{/if}
<p class="mt-1 text-xs text-gray-400 dark:text-neutral-500">
	Places: <a
		href="https://www.geonames.org/"
		rel="noreferrer"
		class="underline hover:text-gray-600 dark:hover:text-neutral-300"
	>
		GeoNames
	</a>
</p>
