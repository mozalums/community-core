import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';

// F8: the location settings page as the server renders it, which is what a
// browser without JavaScript gets: one POST form to ?/save, a Preview button
// posting the same fields to ?/preview, and the preview line computed from
// the values in the form.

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
const line = (body: string) =>
	flat(
		body
			.split('data-preview-line')[1]
			.split('</p>')[0]
			.replace(/^[^>]*>/, '')
	).trim();

test('F8 R3: one POST form to ?/save holds every control, with the saved values', () => {
	const body = html();
	assert.match(body, /<form[^>]*method="POST"[^>]*action="\?\/save"/);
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

test('F8 R4: the preview sits below the radius controls, with a Preview button to ?/preview', () => {
	const body = html();
	assert.ok(body.indexOf('name="tier3_km"') < body.indexOf('id="preview-city"'));
	assert.match(body, /<input[^>]*id="preview-city"[^>]*name="city"/);
	assert.match(body, /<button[^>]*type="submit"[^>]*formaction="\?\/preview"[^>]*>\s*Preview/);
	assert.match(body, /Places: <a[^>]*geonames/);
});

test('F8 R4: a no-JavaScript preview renders the line from the posted values', () => {
	const form = (values: object) => ({
		previewed: true,
		values: { ...VALUES, ...values },
		city: 'San Francisco',
		place: SF,
		line: null
	});
	assert.equal(
		line(html(form({ scaled: true }))),
		'San Francisco, California, United States: 827,526 people, 60 km'
	);
	assert.equal(
		line(html(form({}))),
		'San Francisco, California, United States: 827,526 people, 50 km'
	);
	assert.equal(
		line(html(form({ enabled: false }))),
		'San Francisco, California, United States: 827,526 people, only members in this city'
	);
	const body = html(form({ scaled: true, tier2Pop: '900000' }));
	assert.equal(line(body), 'San Francisco, California, United States: 827,526 people, 30 km');
	assert.match(body, /<input[^>]*name="tier2_pop"[^>]*value="900000"/);
	assert.match(body, /<input[^>]*name="city"[^>]*value="San Francisco"/);
});

test('F8 R3: a refused save shows the rule and keeps what the admin typed', () => {
	const body = html({
		error: 'Radius for every city must be a whole number from 1 to 200 km.',
		field: 'km',
		values: { ...VALUES, km: '201' }
	});
	assert.match(flat(body), /Radius for every city must be a whole number from 1 to 200 km/);
	assert.match(body, /<input[^>]*name="km"[^>]*value="201"[^>]*aria-invalid="true"/);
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
