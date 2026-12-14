// The place gazetteer in Postgres: loading the vendored GeoNames snapshot,
// the picker's search, and turning a member's typed city into a place.
// Pure: no SvelteKit or $env imports, so the migration engine and the scripts
// run it over their own client.
//
// Nothing here reaches GeoNames or any other service. The snapshot is a file
// in this repository, read from disk at migration time.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseSnapshot } from './snapshot';

export type Client = {
	query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
};

export async function rowsOf<R>(client: Client, text: string, values?: unknown[]): Promise<R[]> {
	return (await client.query(text, values)).rows as R[];
}

// Relative to the working directory, which is the repository root for every
// script and test and /app in the image, where the Dockerfile puts the file.
// The built server bundle has no source tree beside it to resolve against.
export const GEO_SNAPSHOT_FILE = resolve('src/lib/server/geo/places.tsv.gz');

// Search's folding (searchMembers in members.ts), so a name typed into the
// picker and a name stored here compare the way member search compares them.
export const foldSql = (value: string) => `search_unaccent(lower(normalize(${value}, NFC)))`;

export type Place = {
	id: number;
	name: string;
	countryCode: string;
	countryName: string;
	admin1Name: string;
	population: number;
};

const PLACE_COLUMNS = `p.id, p.name, p.country_code AS "countryCode", p.country_name AS "countryName",
	p.admin1_name AS "admin1Name", p.population`;

export const placeLabel = (p: Pick<Place, 'name' | 'admin1Name' | 'countryName'>) =>
	[p.name, p.admin1Name, p.countryName].filter(Boolean).join(', ');

const BATCH = 20_000;

// The name indexes, which the loader drops and rebuilds around its insert:
// building a trigram index over every name at once takes a fraction of the
// time keeping it current row by row does. The `place_id` one is there so
// deleting a place does not scan every name for one still pointing at it.
const NAME_INDEXES = {
	geo_place_name_place_idx: '(place_id)',
	geo_place_name_prefix_idx: '(name_folded text_pattern_ops)',
	geo_place_name_trgm_idx: 'USING gin (name_folded gin_trgm_ops)'
};
export const GEO_NAME_INDEX_SQL = Object.entries(NAME_INDEXES)
	.map(([name, on]) => `CREATE INDEX IF NOT EXISTS ${name} ON geo_place_name ${on};`)
	.join('\n');

// Replaces every row of geo_place and geo_place_name with the snapshot's, on
// the caller's transaction. A place the snapshot still holds keeps its id, so
// member.place_id survives the reload; one it dropped is deleted, and the
// foreign key's ON DELETE SET NULL unlinks its members. The names table is
// truncated, so until the caller commits the picker waits rather than reading
// a half-loaded list. Returns a line for the migration log.
export async function loadGeoSnapshot(
	client: Client,
	file: string = GEO_SNAPSHOT_FILE
): Promise<string> {
	const { date, places } = parseSnapshot(readFileSync(file));
	await client.query(`DROP TABLE IF EXISTS geo_place_load, geo_name_load`);
	await client.query(`CREATE TEMP TABLE geo_place_load (LIKE geo_place)`);
	await client.query(`CREATE TEMP TABLE geo_name_load (place_id integer, name text)`);
	for (let i = 0; i < places.length; i += BATCH) {
		const b = places.slice(i, i + BATCH);
		await client.query(
			`INSERT INTO geo_place_load
			 SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[],
			                      $6::text[], $7::float8[], $8::float8[], $9::int[])`,
			[
				b.map((p) => p.id),
				b.map((p) => p.name),
				b.map((p) => p.asciiName),
				b.map((p) => p.countryCode),
				b.map((p) => p.countryName),
				b.map((p) => p.admin1Name),
				b.map((p) => p.lat),
				b.map((p) => p.lon),
				b.map((p) => p.population)
			]
		);
		const ids: number[] = [];
		const names: string[] = [];
		for (const p of b) {
			for (const n of [p.name, p.asciiName, ...p.alternates]) {
				if (!n) continue;
				ids.push(p.id);
				names.push(n);
			}
		}
		await client.query(`INSERT INTO geo_name_load SELECT * FROM unnest($1::int[], $2::text[])`, [
			ids,
			names
		]);
	}
	// The indexes are dropped in the names table's own schema, never one an
	// unqualified name would find further along the search path.
	const [{ schema }] = await rowsOf<{ schema: string }>(
		client,
		`SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE c.oid = 'geo_place_name'::regclass`
	);
	await client.query(`TRUNCATE geo_place_name`);
	for (const name of Object.keys(NAME_INDEXES)) {
		await client.query(`DROP INDEX IF EXISTS "${schema}".${name}`);
	}
	await client.query(
		`DELETE FROM geo_place g WHERE NOT EXISTS (SELECT 1 FROM geo_place_load l WHERE l.id = g.id)`
	);
	await client.query(
		`INSERT INTO geo_place SELECT * FROM geo_place_load
		 ON CONFLICT (id) DO UPDATE SET
		   name = EXCLUDED.name, ascii_name = EXCLUDED.ascii_name,
		   country_code = EXCLUDED.country_code, country_name = EXCLUDED.country_name,
		   admin1_name = EXCLUDED.admin1_name, lat = EXCLUDED.lat, lon = EXCLUDED.lon,
		   population = EXCLUDED.population`
	);
	await client.query(
		`INSERT INTO geo_place_name (place_id, name_folded)
		 SELECT DISTINCT place_id, ${foldSql('name')} FROM geo_name_load`
	);
	await client.query(GEO_NAME_INDEX_SQL);
	await client.query(`DROP TABLE geo_place_load, geo_name_load`);
	await client.query(`DELETE FROM geo_snapshot`);
	await client.query(`INSERT INTO geo_snapshot (snapshot_date, places) VALUES ($1, $2)`, [
		date,
		places.length
	]);
	return `geo: loaded ${places.length} places from the GeoNames snapshot of ${date}`;
}

// What the picker may send: two characters once folded, or nothing is asked.
export const MIN_QUERY = 2;

// Every code point whose fold (foldSql on that one character) is not one
// character long, by folded length, as hex code points and ranges: combining
// marks fold to nothing, ligatures and symbols to several letters. It is the
// unaccent dictionary's rules on the pinned Postgres image, read off the
// database rather than retyped, and places.pg.test.ts fails when the two
// disagree. Every rule's source is one character, so a folded string's length
// is the sum of its characters' lengths once composed.
const FOLD_LENGTH_RULES = [
	'0:300-362,20dd-20e0,20e2-20e4',
	'2:ab,bb,c6,de-df,e6,fe,132-133,149,152-153,195,1a2-1a3,1c4-1cc,1f1-1f3,1f6,238-239,276,2a3,2a5-2a6,2aa-2ab,1d01,1d6b,1d7a,1e9e,1efa-1efb,2016,201e,2025,203c,2047-2049,20a0,20a2,20a4,20b9-20ba,2103,2109,2116,211e,2161,2163,2165,2168,216a,2171,2173,2175,2178,217a,2225,226a-226b,2488-2490,2985-2986,2a75,300a-300b,3372-3373,3375-3377,337a,3380-3381,3383-3387,338a-338b,338e-3390,3399-339a,339c-339e,33a9,33b0-33b1,33b3-33b5,33b7-33bb,33bd-33bf,33c3-33c5,33c8-33d1,33d3-33d4,33d7,33da-33dd,a732-a73d,a74e-a74f,a760-a761,a764-a767,fb00-fb02,fb05-fb06,fe30,fe3d-fe3e,ff5f-ff60,ffe9,ffeb,1f100-1f10a',
	'3:a9,ae,b1,2026,20a3,20a7,2100-2101,2105-2106,2117,2121,213b,215f,2162,2166,216b,2172,2176,217b,2474-247c,2491-24b5,2a74,2a76,3371,3374,3388,3391-3394,33a7,33aa-33ad,33c7,33d2,33d5-33d6,33d9,33de-33df,fb03-fb04,fe19,1f110-1f129',
	'4:bc-be,2150-2151,2153-215e,2167,2177,2189,247d-2487,3389,33c2,33c6,33d8',
	'5:2152,33ae'
];

export const FOLDED_LENGTH: ReadonlyMap<number, number> = new Map(
	FOLD_LENGTH_RULES.flatMap((rule) => {
		const [n, ranges] = rule.split(':');
		return ranges.split(',').flatMap((r) => {
			const [lo, hi = lo] = r.split('-').map((h) => parseInt(h, 16));
			return Array.from({ length: hi - lo + 1 }, (_, i) => [lo + i, Number(n)] as const);
		});
	})
);

// The length foldSql would give `text`, without asking the database, so a
// query too short to search is turned away before any SQL runs.
export function foldedLength(text: string): number {
	let n = 0;
	for (const ch of text.normalize('NFC')) n += FOLDED_LENGTH.get(ch.codePointAt(0)!) ?? 1;
	return n;
}
export const MAX_RESULTS = 10;

const likePrefix = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`) + '%';

// The picker's answer for typed text: names equal to it, then names starting
// with it, then (only to fill a short list) names trigram-similar to it, each
// band biggest place first. A place is listed once, in its best band.
export async function searchPlaces(
	client: Client,
	q: string
): Promise<{ id: number; label: string }[]> {
	const text = q.normalize('NFC').trim();
	if (foldedLength(text) < MIN_QUERY) return [];
	const folded = await rowsOf<{ f: string }>(client, `SELECT ${foldSql('$1')} AS f`, [text]);
	const f = folded[0].f;
	if ([...f].length < MIN_QUERY) return [];
	const rows = await rowsOf<Place>(
		client,
		`SELECT ${PLACE_COLUMNS}
		   FROM (SELECT place_id, min(CASE WHEN name_folded = $1 THEN 0 ELSE 1 END) AS band
		           FROM geo_place_name
		          WHERE name_folded LIKE $2
		          GROUP BY place_id) m
		   JOIN geo_place p ON p.id = m.place_id
		  ORDER BY m.band, p.population DESC, p.id
		  LIMIT ${MAX_RESULTS}`,
		[f, likePrefix(f)]
	);
	if (rows.length < MAX_RESULTS) {
		const near = await rowsOf<Place>(
			client,
			`SELECT ${PLACE_COLUMNS}
			   FROM (SELECT DISTINCT place_id FROM geo_place_name
			          WHERE name_folded % $1 AND NOT (name_folded LIKE $2)) m
			   JOIN geo_place p ON p.id = m.place_id
			  WHERE p.id <> ALL ($3::int[])
			  ORDER BY p.population DESC, p.id
			  LIMIT ${MAX_RESULTS - rows.length}`,
			[f, likePrefix(f), rows.map((r) => r.id)]
		);
		rows.push(...near);
	}
	return rows.map((p) => ({ id: p.id, label: placeLabel(p) }));
}

export async function findPlace(client: Client, id: number): Promise<Place | null> {
	const rows = await rowsOf<Place>(
		client,
		`SELECT ${PLACE_COLUMNS} FROM geo_place p WHERE p.id = $1`,
		[id]
	);
	return rows[0] ?? null;
}

// Country names COUNTRIES (src/lib/data/field-options.ts) spells differently
// from GeoNames' countryInfo.txt, lowercased, to the ISO code. Every other
// country value is matched against the snapshot's own names.
const COUNTRY_ALIASES: Record<string, string> = {
	'cape verde': 'CV',
	congo: 'CG',
	'czech republic': 'CZ',
	'dr congo': 'CD',
	netherlands: 'NL',
	palestine: 'PS',
	'timor-leste': 'TL'
};

const foldCountry = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();

// Whether a stored country value names the place's country.
export function inCountry(p: Pick<Place, 'countryCode' | 'countryName'>, country: string): boolean {
	const f = foldCountry(country);
	if (!f) return false;
	if (Object.hasOwn(COUNTRY_ALIASES, f)) return COUNTRY_ALIASES[f] === p.countryCode;
	return foldCountry(p.countryName) === f;
}

// Every place one of whose names folds to the same text as `text`.
export async function placesNamed(client: Client, text: string): Promise<Place[]> {
	const t = text.normalize('NFC').trim();
	if (!t) return [];
	const rows = await rowsOf<Place>(
		client,
		`SELECT ${PLACE_COLUMNS}
		   FROM geo_place p
		  WHERE p.id IN (SELECT place_id FROM geo_place_name WHERE name_folded = ${foldSql('$1')})
		  ORDER BY p.population DESC, p.id`,
		[t]
	);
	return rows;
}

// The place typed text names, or null. One place by that name is it; among
// several, the biggest in the given country is, when no other there ties it.
// A member's current place wins while the text still names it, so a save that
// leaves the city alone keeps the link a pick made, whatever else shares the
// name. Anything else is left unlinked rather than guessed.
export async function resolvePlaceText(
	client: Client,
	text: string,
	hint: { country?: string; currentPlaceId?: number | null } = {}
): Promise<Place | null> {
	const named = await placesNamed(client, text);
	if (named.length <= 1) return named[0] ?? null;
	const current = named.find((p) => p.id === hint.currentPlaceId);
	if (current) return current;
	const here = named.filter((p) => inCountry(p, hint.country ?? ''));
	if (here.length === 1) return here[0];
	if (here.length > 1 && here[0].population > here[1].population) return here[0];
	return null;
}

// How close a misspelt query has to come to a place name to stand for it, and
// how many such places it may stand for. Higher than the picker's 0.3: the
// picker offers a list to choose from, while search widens the results on its
// own, so a query has to be near enough to read as a typo.
export const QUERY_PLACE_SIMILARITY = 0.5;
export const MAX_QUERY_PLACES = 5;

export type QueryPlace = Place & { lat: number; lon: number };

// The places a whole search query names: every place one of whose names
// folds to the query, or when none does, the few whose names are
// trigram-close to it, closest first.
//
// The directory searches as the member types, so a query that only begins a
// name ("san", "new y") has to name nothing, or results would widen around
// some other place mid-word. Similarity alone does not ensure that ("new y"
// scores 0.5 against "new york"), nor does equality: "san" is a town in Mali
// and San Diego's airport code. So a query that begins any place name is
// never read as a typo, and an exact match stands only when the query does
// not also begin the own name of a place at least as big as any it equals:
// "san" begins Santiago and "chi" Chicago itself, while "nyc" begins nothing
// as big as New York City.
export async function placesForQuery(client: Client, q: string): Promise<QueryPlace[]> {
	const text = q.normalize('NFKC').trim().replace(/\s+/gu, ' ');
	if (!text) return [];
	const [folded] = await rowsOf<{ f: string }>(client, `SELECT ${foldSql('$1')} AS f`, [text]);
	const f = folded?.f;
	if (!f) return [];
	const cols = `${PLACE_COLUMNS}, p.lat, p.lon`;
	// Whether the query begins a longer name: any name at all, or with
	// `atLeast`, the own name of a place at least that big (an alternate as
	// long as "San Francisco de Quito" says little about what is being typed).
	const begunBy = async (atLeast?: number) =>
		(
			await rowsOf(
				client,
				`SELECT 1 FROM geo_place_name n JOIN geo_place p ON p.id = n.place_id
				  WHERE n.name_folded LIKE $1 AND n.name_folded <> $2
				    AND ($3::int IS NULL OR (
				          p.population >= $3
				          AND n.name_folded IN (${foldSql('p.name')}, ${foldSql('p.ascii_name')})))
				  LIMIT 1`,
				[likePrefix(f), f, atLeast ?? null]
			)
		).length > 0;

	const exact = await rowsOf<QueryPlace>(
		client,
		`SELECT ${cols} FROM geo_place p
		  WHERE p.id IN (SELECT place_id FROM geo_place_name WHERE name_folded = $1)
		  ORDER BY p.population DESC, p.id`,
		[f]
	);
	if (exact.length) {
		return (await begunBy(exact[0].population)) ? [] : exact;
	}
	if (await begunBy()) return [];
	return rowsOf<QueryPlace>(
		client,
		`SELECT ${cols}
		   FROM (SELECT place_id, max(similarity(name_folded, $1)) AS sim
		           FROM geo_place_name
		          WHERE name_folded % $1
		          GROUP BY place_id) m
		   JOIN geo_place p ON p.id = m.place_id
		  WHERE m.sim >= $2
		  ORDER BY m.sim DESC, p.population DESC, p.id
		  LIMIT ${MAX_QUERY_PLACES}`,
		[f, QUERY_PLACE_SIMILARITY]
	);
}
