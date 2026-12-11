import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { startViteServer } from '$lib/server/vite-test-server';
import { PLACES_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// The profile editor on a skin whose city is a `places` field, server-rendered
// as a browser without JavaScript receives it.

mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(PLACES_FIELDS) });
const unexpected = () => {
	throw new Error('unexpected database access');
};
mock.module('$lib/server/postgres', {
	namedExports: { query: unexpected, withTransaction: unexpected, pgPool: unexpected }
});

const { readEditFields, formUpdate } = await import('$lib/server/member-edit');

const MEMBER = {
	name: 'Nomi Vance',
	city: 'Paris',
	email: 'nomi@example.org',
	identSubject: 'email:nomi@example.org',
	data: { fullName: 'Nomi Vance', land: 'France', town: 'Paris' },
	privateData: {}
} as never;

const store = <T>(value: T) => ({
	subscribe(fn: (v: T) => void) {
		fn(value);
		return () => {};
	}
});

async function renderEditor(unmatched = false): Promise<string> {
	const server = await startViteServer({
		server: { middlewareMode: true, watch: null, hmr: false },
		appType: 'custom'
	});
	try {
		const { default: Page } = await server.ssrLoadModule(
			'/src/routes/group/[slug]/members/[id]/edit/+page.svelte'
		);
		const { render } = await server.ssrLoadModule('svelte/server');
		const data = {
			group: { slug: 'example', name: 'Example Community' },
			editName: 'Nomi Vance',
			fields: readEditFields(MEMBER),
			place: {
				field: 'town',
				current: { id: 2988507, label: 'Paris, Île-de-France, France' },
				unmatched
			},
			affiliations: {
				options: [],
				checks: {},
				other: '',
				publicProfile: false,
				asked: false,
				hasOther: false,
				hasPublicProfile: false
			}
		};
		const context = new Map([
			[
				'__svelte__',
				{
					page: store({
						url: new URL('http://localhost/group/example/members/id/edit'),
						params: { id: 'id' }
					}),
					navigating: store(null),
					updated: store(false)
				}
			]
		]);
		return render(Page, { props: { data, form: null }, context }).body;
	} finally {
		await server.close();
	}
}

test('F7 R3: beside a places field the country has no control; its value is the place’s', () => {
	const names = readEditFields(MEMBER).map((f) => [f.name, f.options ?? null]);
	assert.deepEqual(names, [
		['fullName', null],
		['town', 'places']
	]);
});

test('F7 R5: without JavaScript the place field is a plain text input holding the city, with the credit', async () => {
	const body = await renderEditor();
	assert.doesNotMatch(body, /name="land"/);
	const inputs = [...body.matchAll(/<input\b[^>]*name="town(?::place)?"[^>]*>/g)].map((m) => m[0]);
	assert.equal(inputs.length, 1, inputs.join('\n'));
	assert.match(inputs[0], /type="text"/);
	assert.match(inputs[0], /value="Paris"/);
	assert.doesNotMatch(body, /role="listbox"/);
	assert.match(body, /Places: <a[^>]*href="https:\/\/www\.geonames\.org\/"[^>]*>GeoNames<\/a>/);
	assert.doesNotMatch(body, /matched no place/);
});

test('F7 R5: after a save that matched no place, the form says the city was kept as typed', async () => {
	assert.match(
		await renderEditor(true),
		/“Paris” matched no place on the list, so it was kept as you typed it/
	);
});

test('F7 R5: the picker’s id posts as <key>:place and reaches the update beside the text', () => {
	const form = new FormData();
	form.set('town', 'Paris, Île-de-France, France');
	form.set('town:place', '2988507');
	const u = formUpdate(form);
	assert.deepEqual({ ...u.updates }, { town: 'Paris, Île-de-France, France' });
	assert.deepEqual({ ...u.places }, { town: '2988507' });
});
