import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	NEARBY_DEFAULTS,
	nearbyFormValues,
	nearbyPreviewLine,
	nearbyRadiusKm,
	parseNearby,
	type NearbyFormValues
} from './nearby';

const SCALED = { ...NEARBY_DEFAULTS, nearbyScaled: true };
const SF = { label: 'San Francisco, California, United States', population: 827_526 };

test('F8 R1: nearbyRadiusKm puts each threshold in the tier above it', () => {
	assert.equal(nearbyRadiusKm(SCALED, 49_999), 15);
	assert.equal(nearbyRadiusKm(SCALED, 50_000), 30);
	assert.equal(nearbyRadiusKm(SCALED, 499_999), 30);
	assert.equal(nearbyRadiusKm(SCALED, 500_000), 60);
	assert.equal(nearbyRadiusKm(SCALED, 8_804_190), 60);
});

test('F8 R1: a population of 0 counts as the smallest tier', () => {
	assert.equal(nearbyRadiusKm(SCALED, 0), 15);
	assert.equal(nearbyRadiusKm({ ...SCALED, nearbyTier1Pop: 1 }, 0), 15);
});

test('F8 R1: with scaling off every place gets the one radius', () => {
	for (const pop of [0, 49_999, 50_000, 500_000, 8_804_190]) {
		assert.equal(nearbyRadiusKm(NEARBY_DEFAULTS, pop), 50);
		assert.equal(nearbyRadiusKm({ ...NEARBY_DEFAULTS, nearbyKm: 7 }, pop), 7);
	}
});

const form = (over: Partial<NearbyFormValues> = {}) => ({
	...nearbyFormValues(NEARBY_DEFAULTS),
	...over
});

test('F8 R3: the form refuses what the column constraints refuse, naming the field', () => {
	const cases: [Partial<NearbyFormValues>, string, RegExp][] = [
		[{ km: '0' }, 'km', /Radius for every city must be a whole number from 1 to 200 km/],
		[{ km: '201' }, 'km', /1 to 200 km/],
		[{ km: '2.5' }, 'km', /whole number/],
		[{ km: '' }, 'km', /whole number/],
		[{ tier1Km: '0' }, 'tier1_km', /Radius under the first threshold .* 1 to 200 km/],
		[{ tier2Km: '201' }, 'tier2_km', /Radius under the second threshold .* 1 to 200 km/],
		[{ tier3Km: '-1' }, 'tier3_km', /Radius for larger cities .* 1 to 200 km/],
		[{ tier1Pop: '0' }, 'tier1_pop', /First population threshold must be a whole number from 1/],
		[{ tier1Pop: '3000000000' }, 'tier1_pop', /2,147,483,647/],
		[
			{ tier2Pop: '50000' },
			'tier2_pop',
			/Second population threshold must be larger than the first/
		],
		[{ tier2Pop: '40000' }, 'tier2_pop', /larger than the first/],
		[{ tier1Km: '31' }, 'tier2_km', /Radius under the second threshold must be at least/],
		[{ tier3Km: '29' }, 'tier3_km', /Radius for larger cities must be at least/]
	];
	for (const [over, field, message] of cases) {
		const r = parseNearby(form(over));
		assert.equal(r.problem?.field, field, JSON.stringify(over));
		assert.match(r.problem!.message, message, JSON.stringify(over));
	}
	assert.deepEqual(parseNearby(form()).settings, NEARBY_DEFAULTS);
	assert.deepEqual(parseNearby(form({ tier1Km: '30', tier3Km: '30', scaled: true })).settings, {
		...SCALED,
		nearbyTier1Km: 30,
		nearbyTier3Km: 30
	});
});

test('F8 R4: the preview line for San Francisco in each mode', () => {
	assert.equal(
		nearbyPreviewLine(SF, SCALED),
		'San Francisco, California, United States: 827,526 people, 60 km'
	);
	assert.equal(
		nearbyPreviewLine(SF, { ...SCALED, nearbyTier2Pop: 900_000 }),
		'San Francisco, California, United States: 827,526 people, 30 km'
	);
	assert.equal(
		nearbyPreviewLine(SF, NEARBY_DEFAULTS),
		'San Francisco, California, United States: 827,526 people, 50 km'
	);
	assert.equal(
		nearbyPreviewLine(SF, { ...SCALED, nearbyEnabled: false }),
		'San Francisco, California, United States: 827,526 people, only members in this city'
	);
});
