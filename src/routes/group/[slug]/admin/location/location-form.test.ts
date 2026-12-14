import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';

// F8: the location settings page as the server renders it. It is one plain
// form with no client code, so this is what every browser gets: the button
// posts to ?/preview until a preview succeeds, then reads Save and posts to
// ?/save with the previewed values in hidden fields.

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$app/forms': 'export const enhance = () => ({ destroy() {} }); export const deserialize = JSON.parse;',
    '$app/stores': 'export const page = { subscribe(run) { run({ url: new URL("http://localhost/admin/location"), params: {} }); return () => {}; } };'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }`)
);
registerHooks({
	load(url, context, nextLoad) {
		if (!url.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});

const { render } = await import('svelte/server');
const { default: Page } = await import(
	pathToFileURL(resolve('src/routes/group/[slug]/admin/location/+page.svelte')).href
);

const VALUES = {
	enabled: true,
	scaled: false,
	km: '50',
	tier1Pop: '50000',
	tier1Km: '15',
	tier2Pop: '500000',
	tier2Km: '30',
	tier3Km: '60'
};
const DATA = { group: { slug: 'example' }, values: VALUES };
const SF = { id: 5391959, label: 'San Francisco, California, United States', population: 827526 };

const html = (form: unknown = null) =>
	render(Page, { props: { data: DATA, form } as never }).body.replace(/<!--[^>]*-->/g, '');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const button = (body: string) => {
	const all = body.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
	assert.equal(all.length, 1, 'the form has more than one button');
	return flat(all[0].replace(/<[^>]*>/g, '')).trim();
};
const action = (body: string) => body.match(/<form[^>]*action="([^"]*)"/)?.[1];
const hidden = (body: string) =>
	Object.fromEntries(
		[...body.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map((m) => [
			m[0].match(/name="([^"]*)"/)![1],
			m[0].match(/value="([^"]*)"/)?.[1] ?? ''
		])
	);
const lines = (body: string) =>
	[
		...body
			.split('data-preview-lines')[1]
			.split('</ul>')[0]
			.matchAll(/<li>([\s\S]*?)<\/li>/g)
	].map((m) => flat(m[1]).trim());

test('F8 R3: one POST form holds every control, with the saved values', () => {
	const body = html();
	assert.match(body, /<form[^>]*method="POST"/);
	assert.equal(body.match(/<form/g)?.length, 1);
	assert.match(body, /<input[^>]*type="checkbox"[^>]*name="enabled"[^>]*checked/);
	assert.match(flat(body), /Include members in nearby cities/);
	assert.match(body, /<input[^>]*type="radio"[^>]*name="mode"[^>]*value="single"[^>]*checked/);
	assert.match(
		body,
		/<input[^>]*type="radio"[^>]*name="mode"[^>]*value="scaled"(?![^>]*checked)[^>]*>/
	);
	assert.match(flat(body), /Same radius for every city/);
	assert.match(flat(body), /Scale by city population/);
	for (const [name, value] of [
		['km', '50'],
		['tier1_pop', '50000'],
		['tier1_km', '15'],
		['tier2_pop', '500000'],
		['tier2_km', '30'],
		['tier3_km', '60']
	]) {
		assert.match(body, new RegExp(`<input[^>]*name="${name}"[^>]*value="${value}"`), name);
	}
	assert.equal(flat(body).match(/Population under/g)?.length, 2);
	assert.match(flat(body), /Larger cities:/);
});

test('F8 R4: the page first offers Preview to ?/preview, with a plain city input below the radii', () => {
	const body = html();
	assert.equal(button(body), 'Preview');
	assert.equal(action(body), '?/preview');
	assert.deepEqual(hidden(body), {});
	assert.ok(body.indexOf('name="tier3_km"') < body.indexOf('id="preview-city"'));
	assert.match(body, /<input[^>]*id="preview-city"[^>]*name="city"[^>]*type="text"/);
	assert.match(body, /Places: <a[^>]*geonames/);
	assert.deepEqual(lines(body), []);
});

test('F8 R4: a preview renders its lines, the posted values, hidden previewed values and Save', () => {
	const values = { ...VALUES, scaled: true, tier2Pop: '900000' };
	const line = `${SF.label}: 827,526 people, 30 km`;
	const body = html({ previewed: values, values, city: 'San Francisco', lines: [line] });
	assert.deepEqual(lines(body), [line]);
	assert.equal(button(body), 'Save');
	assert.equal(action(body), '?/save');
	assert.match(body, /<input[^>]*name="tier2_pop"[^>]*value="900000"/);
	assert.match(body, /<input[^>]*name="city"[^>]*value="San Francisco"/);
	assert.deepEqual(hidden(body), {
		previewed_enabled: 'on',
		previewed_mode: 'scaled',
		previewed_km: '50',
		previewed_tier1_pop: '50000',
		previewed_tier1_km: '15',
		previewed_tier2_pop: '900000',
		previewed_tier2_km: '30',
		previewed_tier3_km: '60'
	});
});

test('F8 R4: a preview of a city that resolves to nothing says so; an empty city shows no line', () => {
	const missed = html({ previewed: VALUES, values: VALUES, city: 'Nowhereville', lines: [] });
	assert.deepEqual(lines(missed), ['No place matches “Nowhereville”']);
	assert.equal(button(missed), 'Save');
	const empty = html({ previewed: VALUES, values: VALUES, city: '', lines: [] });
	assert.deepEqual(lines(empty), []);
	assert.equal(button(empty), 'Save');
});

test('F8 R3: a refused value shows the rule, keeps what the admin typed and leaves Preview', () => {
	const body = html({
		error: 'Radius for every city must be a whole number from 1 to 200 km.',
		field: 'km',
		values: { ...VALUES, km: '201' },
		city: 'San Francisco'
	});
	assert.match(flat(body), /Radius for every city must be a whole number from 1 to 200 km/);
	assert.match(body, /<input[^>]*name="km"[^>]*value="201"[^>]*aria-invalid="true"/);
	assert.equal(button(body), 'Preview');
	assert.equal(action(body), '?/preview');
	assert.deepEqual(hidden(body), {});
});

test('F8 R4: after a save the page shows the saved values, Saved and Preview', () => {
	const body = html({ saved: true, values: { ...VALUES, km: '25' } });
	assert.match(flat(body), /Saved\./);
	assert.match(body, /<input[^>]*name="km"[^>]*value="25"/);
	assert.equal(button(body), 'Preview');
	assert.deepEqual(hidden(body), {});
});

test('F8 R3: the page source holds no use:enhance and no client form state', () => {
	const src = readFileSync('src/routes/group/[slug]/admin/location/+page.svelte', 'utf8');
	assert.doesNotMatch(src, /use:enhance/);
	assert.doesNotMatch(src, /\$app\/forms|\$state|\$effect|PlacePicker|fetch\(|bind:/);
});

test('F8 R3: the admin nav links the page beside Landing page', () => {
	const nav = readFileSync('src/routes/group/[slug]/admin/+layout.svelte', 'utf8');
	assert.match(
		nav,
		/label: 'Landing page'[^\n]*\n\s*\{ href: `\$\{base\}\/admin\/location`, label: 'Location search'/
	);
});

test('F8 R5: features.md and data-model.md describe nearby search and its settings', () => {
	const features = readFileSync('docs/features.md', 'utf8');
	const section = features.split('### Nearby search')[1]?.split(/\n#{2,3} /)[0];
	assert.ok(section, 'no Nearby search section');
	for (const phrase of [
		'whole query is a place name',
		'`NYC`',
		'`san francuisco`',
		'only begins a place name',
		'`Springfield`',
		'Members the words matched come first',
		'nearest first',
		'found by text only',
		'/admin/location',
		'Include members in nearby cities',
		'Same radius for every city',
		'50 km',
		'Scale by city population',
		'under 50,000 people, 15 km; under 500,000, 30 km; larger cities, 60 km',
		'`location.updated`',
		'827,526 people, 60 km',
		'only members in this city',
		'`?/preview`'
	]) {
		assert.ok(section.includes(phrase), `the section omits "${phrase}"`);
	}
	const model = readFileSync('docs/data-model.md', 'utf8');
	const group = model.split('- **`group`**')[1]?.split('\n- **')[0] ?? '';
	for (const col of [
		'nearby_enabled',
		'nearby_scaled',
		'nearby_km',
		'nearby_tier1_pop',
		'nearby_tier1_km',
		'nearby_tier2_pop',
		'nearby_tier2_km',
		'nearby_tier3_km'
	]) {
		assert.ok(group.includes(`\`${col}\``), `the group entry omits ${col}`);
	}
	assert.match(group, /every radius from 1 to 200/);
	assert.match(group, /`0 < nearby_tier1_pop < nearby_tier2_pop`/);
	assert.match(group, /`nearby_tier1_km <= nearby_tier2_km <= nearby_tier3_km`/);
	assert.match(model, /GiST index on `ll_to_earth\(lat, lon\)`/);
});
