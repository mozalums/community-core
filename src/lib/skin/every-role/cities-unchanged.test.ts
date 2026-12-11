import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { HISTORICAL_KEY_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// A skin that keeps a countries select and a cities select, and no places
// field, edits as it did before places existed: both controls render, and a
// save writes the two values and never asks the gazetteer or member.place_id.

mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(HISTORICAL_KEY_FIELDS) });

const log: string[] = [];
const row = {
	email: 'nomi@example.org',
	ident_subject: 'email:nomi@example.org',
	data: { startYear: 'Nomi Vance', homeland: 'Japan', settlement: 'Tokyo' },
	private_data: {},
	name: 'Nomi Vance',
	city: null,
	place_id: null
};
const client = {
	query: async (text: string, values: unknown[] = []) => {
		log.push(text);
		if (/FROM member\s+WHERE group_id = \$1 AND id = \$2 AND status = 'active'/.test(text)) {
			return { rows: [structuredClone(row)], rowCount: 1 };
		}
		if (/^UPDATE member\s+SET data/.test(text.trim())) {
			Object.assign(row, { data: JSON.parse(values[2] as string) });
		}
		return { rows: [], rowCount: 1 };
	}
};
mock.module('$lib/server/postgres', {
	namedExports: {
		query: client.query,
		withTransaction: (fn: (c: typeof client) => Promise<unknown>) => fn(client),
		pgPool: () => null
	}
});

const { readEditFields, saveMemberProfile } = await import('$lib/server/member-edit');

test('F7 R3: a countries plus cities skin renders both selects and saves both values, never a place', async () => {
	const member = {
		name: 'Nomi Vance',
		city: null,
		email: row.email,
		identSubject: row.ident_subject,
		data: row.data,
		privateData: {}
	} as never;
	const controls = readEditFields(member)
		.filter((f) => f.options === 'countries' || f.options === 'cities')
		.map((f) => [f.name, f.options, f.value]);
	assert.deepEqual(controls, [
		['homeland', 'countries', 'Japan'],
		['settlement', 'cities', 'Tokyo']
	]);

	const n = await saveMemberProfile(
		{ id: 'g', slug: 'example' } as never,
		{ id: 'm' },
		{
			updates: { homeland: 'Canada', settlement: 'Toronto' },
			checks: {},
			other: '',
			publicProfile: false
		},
		{ actorSubject: 'email:nomi@example.org', actorEmail: 'nomi@example.org' },
		{ admin: false }
	);
	assert.equal(n, 2);
	assert.deepEqual(
		{ homeland: row.data.homeland, settlement: row.data.settlement },
		{ homeland: 'Canada', settlement: 'Toronto' }
	);
	assert.deepEqual(
		log.filter((t) => /geo_|place_id\s*=/.test(t)),
		[],
		'no gazetteer query and no place write'
	);
});

test('F7 R5: a place control for a field that is not a places field is refused, not dropped', async () => {
	const { MemberWriteError } = await import('$lib/server/member-write');
	log.length = 0;
	await assert.rejects(
		saveMemberProfile(
			{ id: 'g', slug: 'example' } as never,
			{ id: 'm' },
			{
				updates: { settlement: 'Toronto' },
				places: { settlement: '6167865' },
				checks: {},
				other: '',
				publicProfile: false
			},
			{ actorSubject: 'email:nomi@example.org', actorEmail: 'nomi@example.org' },
			{ admin: false }
		),
		(e) => e instanceof MemberWriteError && e.status === 400 && /settlement:place/.test(e.message)
	);
	assert.deepEqual(log, []);
});
