import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fixtureSnapshot } from './geo-fixture';
import {
	alternateFromGeonames,
	formatSnapshot,
	latinAlternates,
	parseSnapshot,
	placeFromGeonames
} from './snapshot';

// The snapshot format, on the fixture (real GeoNames rows written the way
// geo:snapshot writes them). No database: these run in every `pnpm test`.
// Whole-file facts (size, row count, country coverage) belong to the one test
// that reads the vendored file, in places-full.pg.test.ts.
//
// Each test is awaited so that importing this module finishes only once they
// have: f7-fixture-review.test.ts imports it from inside a test, and node:test
// cancels subtests still pending when that test returns.

const snap = parseSnapshot(readFileSync(fixtureSnapshot()));
const byId = new Map(snap.places.map((p) => [p.id, p]));

await test('F7 R1: a snapshot names its download date and lists each place once', () => {
	assert.match(snap.date, /^\d{4}-\d{2}-\d{2}$/);
	assert.ok(snap.places.length > 30, `${snap.places.length} places`);
	assert.equal(new Set(snap.places.map((p) => p.id)).size, snap.places.length);
});

await test('F7 R1: each place carries its names, Latin alternates, country, region and population', () => {
	const nyc = byId.get(5128581)!;
	assert.equal(nyc.name, 'New York City');
	assert.ok(nyc.alternates.includes('NYC'));
	assert.deepEqual(
		[nyc.countryCode, nyc.countryName, nyc.admin1Name],
		['US', 'United States', 'New York']
	);
	const sf = byId.get(5391959)!;
	assert.ok(sf.alternates.includes('SF'));
	assert.equal(sf.population, 827_526);
	assert.equal(byId.get(2657896)!.asciiName, 'Zuerich');
	assert.ok(Math.abs(sf.lat - 37.77) < 0.01 && Math.abs(sf.lon + 122.42) < 0.01);
	for (const p of snap.places) {
		for (const a of p.alternates) {
			assert.match(a, /^[A-Za-z .'-]+$/);
			assert.ok(a !== p.name && a !== p.asciiName, `${p.id} repeats its name as an alternate`);
		}
	}
});

await test('F7 R1: a GeoNames row trims to the snapshot fields and survives the file format', () => {
	const cols = Array(19).fill('');
	Object.assign(cols, {
		0: '5391959',
		1: 'San Francisco',
		2: 'San Francisco',
		3: 'SFO,SF,San Francisco',
		4: '37.77493',
		5: '-122.41942',
		8: 'US',
		10: 'CA',
		14: '827526'
	});
	const place = placeFromGeonames(
		cols,
		new Map([['US', 'United States']]),
		new Map([['US.CA', 'California']]),
		new Map([[5391959, ['SF', 'San Francisco', 'サンフランシスコ', 'Frisco', 'SF']]])
	);
	assert.deepEqual(place.alternates, ['SF', 'Frisco']);
	assert.equal(place.admin1Name, 'California');
	const again = parseSnapshot(formatSnapshot({ date: '2026-12-10', places: [place] }));
	assert.deepEqual(again, { date: '2026-12-10', places: [place] });
	assert.deepEqual(latinAlternates(['Paris', 'Parí', 'Lutetia'], 'Paris', 'Paris'), ['Lutetia']);
});

// GeoNames' own labels for these names, from alternatenames/US.zip
// (2026-12-13): an alias is a name or an abbreviation, never a code.
await test('F8 R2: an alias comes from a name or abbreviation row, never a code row', () => {
	const rows = [
		['1', '5128581', 'abbr', 'NYC'],
		['2', '5128581', 'iata', 'NYC'],
		['3', '5368361', 'en', 'LA', '', '1', '1'],
		['4', '5368361', 'iata', 'LAX'],
		['5', '5391811', 'iata', 'SAN'],
		['6', '5391959', 'abbr', 'SF'],
		['7', '5391959', 'iata', 'SFO'],
		['8', '5391959', '', 'Frisco'],
		['9', '5391959', 'zh-CN', 'Jiujinshan'],
		...['icao', 'faac', 'unlc', 'post', 'link', 'wkdt', 'phon', 'piny', 'fr_1793'].map((l, i) => [
			String(10 + i),
			'5391959',
			l,
			'KSFO'
		])
	];
	assert.deepEqual(
		rows.map(alternateFromGeonames).filter(Boolean),
		[
			{ id: 5128581, name: 'NYC' },
			{ id: 5368361, name: 'LA' },
			{ id: 5391959, name: 'SF' },
			{ id: 5391959, name: 'Frisco' },
			{ id: 5391959, name: 'Jiujinshan' }
		]
	);
});
