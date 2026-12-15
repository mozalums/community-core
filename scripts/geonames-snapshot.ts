// Refreshes the vendored GeoNames snapshot, src/lib/server/geo/places.tsv.gz.
// Usage: pnpm geo:snapshot
//
// The only code in this repository that reaches GeoNames. The app reads the
// committed file and nothing else, so a deploy loads bytes that went through
// review. After a refresh, ship the file with a new migration that calls
// loadGeoSnapshot (docs/operations.md).
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import { GEO_SNAPSHOT_FILE } from '../src/lib/server/geo/places';
import { alternateFromGeonames, formatSnapshot, placeFromGeonames } from '../src/lib/server/geo/snapshot';

const DUMP = 'https://download.geonames.org/export/dump/';
const LIMIT = 8 * 1024 * 1024;

async function download(file: string): Promise<Buffer> {
	const res = await fetch(DUMP + file, { signal: AbortSignal.timeout(300_000) });
	if (!res.ok) throw new Error(`${DUMP + file}: HTTP ${res.status}`);
	return Buffer.from(await res.arrayBuffer());
}

// The one member of a zip archive, found through the central directory, as a
// stream: alternateNamesV2.txt is larger than the longest string V8 holds. The
// GeoNames archives are plain deflate with no zip64 records, which is all this
// reads; anything else is refused rather than misread.
function unzipEntry(zip: Buffer, name: string): Readable {
	const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	if (eocd < 0) throw new Error('not a zip archive');
	const entries = zip.readUInt16LE(eocd + 10);
	let at = zip.readUInt32LE(eocd + 16);
	for (let i = 0; i < entries; i++) {
		if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('corrupt zip central directory');
		const method = zip.readUInt16LE(at + 10);
		const size = zip.readUInt32LE(at + 20);
		const nameLen = zip.readUInt16LE(at + 28);
		const extraLen = zip.readUInt16LE(at + 30);
		const commentLen = zip.readUInt16LE(at + 32);
		const local = zip.readUInt32LE(at + 42);
		const entry = zip.toString('utf8', at + 46, at + 46 + nameLen);
		at += 46 + nameLen + extraLen + commentLen;
		if (entry !== name) continue;
		if (size === 0xffffffff || local === 0xffffffff) throw new Error('zip64 archives are not read');
		const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
		const data = zip.subarray(start, start + size);
		if (method === 0) return Readable.from([data]);
		if (method === 8) return Readable.from([data]).pipe(createInflateRaw());
		throw new Error(`${name}: zip method ${method} is not read`);
	}
	throw new Error(`${name} is not in the archive`);
}

const rows = (text: string) =>
	text
		.split('\n')
		.filter((l) => l && !l.startsWith('#'))
		.map((l) => l.split('\t'));

// Each line of a stream that is not blank or a comment, split on tabs.
async function* lines(stream: Readable): AsyncGenerator<string[]> {
	for await (const l of createInterface({ input: stream, crlfDelay: Infinity })) {
		if (l && !l.startsWith('#')) yield l.split('\t');
	}
}

async function main() {
	const date = new Date().toISOString().slice(0, 10);
	const [zip, namesZip, admin1Text, countryText] = await Promise.all([
		download('cities500.zip'),
		download('alternateNamesV2.zip'),
		download('admin1CodesASCII.txt'),
		download('countryInfo.txt')
	]);
	const countries = new Map(rows(countryText.toString('utf8')).map((c) => [c[0], c[4]]));
	const admin1 = new Map(rows(admin1Text.toString('utf8')).map((c) => [c[0], c[1]]));
	const cities: string[][] = [];
	for await (const c of lines(unzipEntry(zip, 'cities500.txt'))) cities.push(c);
	const alternates = new Map<number, string[]>(cities.map((c) => [Number(c[0]), []]));
	for await (const c of lines(unzipEntry(namesZip, 'alternateNamesV2.txt'))) {
		const alt = alternateFromGeonames(c);
		if (alt) alternates.get(alt.id)?.push(alt.name);
	}
	const places = cities.map((c) => placeFromGeonames(c, countries, admin1, alternates));
	// Rows sharing a country and region sit together, so gzip finds their
	// repeated names inside its window: the file is several MB smaller for it.
	places.sort(
		(a, b) =>
			a.countryCode.localeCompare(b.countryCode) ||
			a.admin1Name.localeCompare(b.admin1Name) ||
			a.id - b.id
	);
	const out = formatSnapshot({ date, places });
	if (out.length >= LIMIT) {
		throw new Error(
			`snapshot is ${out.length} bytes, over the ${LIMIT}-byte limit; nothing written`
		);
	}
	writeFileSync(GEO_SNAPSHOT_FILE, out);
	console.log(`${GEO_SNAPSHOT_FILE}: ${places.length} places, ${out.length} bytes, dated ${date}`);
}

main().catch((e) => {
	console.error('[geo:snapshot] failed:', e instanceof Error ? e.message : e);
	process.exit(1);
});
