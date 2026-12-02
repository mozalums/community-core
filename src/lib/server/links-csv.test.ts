// A links field in the roster CSV is one column of `site:handle` pairs. Export then import of the same file is a zero-row diff, and a bad
// pair refuses its own row, and every other row still applies. Runs on the
// default skin, whose `links` field is headed "Links".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memberCsv, type ExportMember } from './member-export';
import { diffImport, parseImport, type ImportDiff, type RosterMember } from './import-core';

const FULL = { includePrivate: true, includeRemoved: true };

const roster: (RosterMember & ExportMember)[] = [
	{
		id: 'm1',
		email: 'ada@example.org',
		status: 'active',
		data: {
			name: 'Ada',
			links: [
				{ site: 'mastodon', handle: 'ada@mastodon.social' },
				{ site: 'linkedin', handle: 'ada-l' }
			]
		},
		privateData: {}
	},
	{
		id: 'm2',
		email: 'bo@example.org',
		status: 'active',
		data: { name: 'Bo', links: [{ site: 'website', handle: 'https://example.org/bo' }] },
		privateData: {}
	},
	{ id: 'm3', email: 'cy@example.org', status: 'active', data: { name: 'Cy' }, privateData: {} }
];
const storedKeys = new Set(roster.flatMap((m) => Object.keys(m.data)));

const preview = (text: string) => {
	const parsed = parseImport(text, { mode: 'merge', storedKeys });
	return { parsed, diff: parsed.errors.length ? null : diffImport(parsed, roster, 'merge') };
};
const refusedRows = (diff: ImportDiff | null) =>
	diff!.refused.map((r) => `row ${r.row.row}: ${r.key}: ${r.reason}`);

test('the export writes one Links column of site:handle pairs, each handle as stored', () => {
	const csv = memberCsv(roster, FULL);
	assert.match(csv, /,Links,/);
	assert.match(csv, /mastodon:ada@mastodon\.social linkedin:ada-l/);
	assert.match(csv, /website:https:\/\/example\.org\/bo/);
	assert.doesNotMatch(csv, /json:/);
});

test('export then import of the same file is a zero-row diff', () => {
	const { parsed, diff } = preview(memberCsv(roster, FULL));
	assert.deepEqual(parsed.errors, []);
	assert.equal(diff!.changed.length, 0, JSON.stringify(diff!.changed));
	assert.equal(diff!.added.length, 0);
	assert.equal(diff!.unchanged, roster.length);
	assert.deepEqual(diff!.errors, []);
});

test('an imported pair goes through the save check, a pasted address becoming its handle', () => {
	const { diff } = preview(
		'Email,Links\r\ncy@example.org,linkedin:https://www.linkedin.com/in/cy-z/?trk=x github:cyz\r\n'
	);
	assert.deepEqual(diff!.changed[0].changes, [
		{
			key: 'links',
			before: undefined,
			after: [
				{ site: 'linkedin', handle: 'cy-z' },
				{ site: 'github', handle: 'cyz' }
			]
		}
	]);
});

test('a bad pair refuses its own row, and the other rows still apply', () => {
	const { parsed, diff } = preview(
		[
			'Email,Links',
			'ada@example.org,linkedin:ada-l',
			'bo@example.org,github:bad/handle',
			'cy@example.org,nopair',
			'dee@example.org,github:a github:b'
		].join('\r\n') + '\r\n'
	);
	assert.deepEqual(parsed.errors, []);
	assert.deepEqual(refusedRows(diff), [
		'row 3: links: GitHub: the part after github.com/',
		'row 4: links: "nopair" is not a site:handle pair',
		'row 5: links: GitHub: only one link per site'
	]);
	assert.deepEqual(
		diff!.changed.map((c) => c.email),
		['ada@example.org']
	);
});

test('an import cell naming a site the skin does not offer is a row error', () => {
	const { parsed, diff } = preview('Email,Links\r\nbo@example.org,myspace:bo\r\n');
	assert.deepEqual(parsed.errors, []);
	assert.deepEqual(refusedRows(diff), ['row 2: links: "myspace" is not a site this community offers']);
});

test('a json: links cell is a row error', () => {
	const cell = 'json:' + JSON.stringify([{ site: 'github', handle: 'bo' }]);
	const { parsed, diff } = preview(
		`Email,Links\r\nbo@example.org,"${cell.replaceAll('"', '""')}"\r\n`
	);
	assert.deepEqual(parsed.errors, []);
	assert.deepEqual(refusedRows(diff), [
		'row 2: links: write the links as site:handle pairs, not JSON'
	]);
});
