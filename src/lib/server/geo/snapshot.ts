// The vendored GeoNames snapshot's format, written by scripts/geonames-snapshot.ts
// and read by loadGeoSnapshot. Pure: no database, no network.
//
// One gzipped TSV. The first line is `# geonames <YYYY-MM-DD>`, the day the
// dump was downloaded; every other line is one place:
//
//   id  name  ascii_name  alternates  country_code  country_name  admin1_name  lat  lon  population
//
// `alternates` is a comma-joined list of the place's Latin-script alternate
// names. GeoNames never puts a tab or newline in a name, and the alternate
// filter admits no comma, so no field needs escaping.

import { gunzipSync, gzipSync } from 'node:zlib';

export type SnapshotPlace = {
	id: number;
	name: string;
	asciiName: string;
	alternates: string[];
	countryCode: string;
	countryName: string;
	admin1Name: string;
	lat: number;
	lon: number;
	population: number;
};

export type Snapshot = { date: string; places: SnapshotPlace[] };

const HEADER = /^# geonames (\d{4}-\d{2}-\d{2})$/;
const LATIN = /^[A-Za-z .'-]+$/;

// The alternate names a member might type in place of the name: Latin script
// only (the picker searches what a Latin keyboard produces), and neither of the
// two names already stored. "NYC" and "SF" are why this exists.
export function latinAlternates(raw: string, name: string, asciiName: string): string[] {
	const out = new Set<string>();
	for (const a of raw.split(',')) {
		const t = a.trim();
		if (t && LATIN.test(t) && t !== name && t !== asciiName) out.add(t);
	}
	return [...out];
}

// One row of cities500.txt (the 19-column GeoNames `geoname` table) as a
// snapshot place, with codes resolved to names. Columns: 0 id, 1 name,
// 2 asciiname, 3 alternatenames, 4 lat, 5 lon, 8 country code, 10 admin1
// code, 14 population.
export function placeFromGeonames(
	cols: readonly string[],
	countries: ReadonlyMap<string, string>,
	admin1: ReadonlyMap<string, string>
): SnapshotPlace {
	const [id, name, ascii, alts, lat, lon] = cols;
	const cc = cols[8];
	return {
		id: Number(id),
		name,
		asciiName: ascii,
		alternates: latinAlternates(alts, name, ascii),
		countryCode: cc,
		countryName: countries.get(cc) ?? '',
		admin1Name: admin1.get(`${cc}.${cols[10]}`) ?? '',
		lat: Number(lat),
		lon: Number(lon),
		population: Number(cols[14]) || 0
	};
}

export function formatSnapshot(s: Snapshot): Buffer {
	const lines = [`# geonames ${s.date}`];
	for (const p of s.places) {
		lines.push(
			[
				p.id,
				p.name,
				p.asciiName,
				p.alternates.join(','),
				p.countryCode,
				p.countryName,
				p.admin1Name,
				p.lat,
				p.lon,
				p.population
			].join('\t')
		);
	}
	return gzipSync(lines.join('\n') + '\n', { level: 9 });
}

// Throws naming the line on anything malformed, so a corrupt or hand-edited
// snapshot fails the migration instead of loading half a gazetteer.
export function parseSnapshot(gz: Buffer): Snapshot {
	const lines = gunzipSync(gz).toString('utf8').split('\n');
	const head = HEADER.exec(lines[0] ?? '');
	if (!head) throw new Error('geo snapshot: first line is not "# geonames <YYYY-MM-DD>"');
	const places: SnapshotPlace[] = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		const c = line.split('\t');
		const p: SnapshotPlace = {
			id: Number(c[0]),
			name: c[1],
			asciiName: c[2],
			alternates: c[3] ? c[3].split(',') : [],
			countryCode: c[4],
			countryName: c[5],
			admin1Name: c[6],
			lat: Number(c[7]),
			lon: Number(c[8]),
			population: Number(c[9])
		};
		if (
			c.length !== 10 ||
			!Number.isInteger(p.id) ||
			!p.name ||
			!/^[A-Z]{2}$/.test(p.countryCode) ||
			!Number.isFinite(p.lat) ||
			!Number.isFinite(p.lon) ||
			!Number.isInteger(p.population)
		) {
			throw new Error(`geo snapshot: line ${i + 1} is malformed`);
		}
		places.push(p);
	}
	return { date: head[1], places };
}
