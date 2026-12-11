// Links members saved before the place picker existed to the place their city
// and country name, where that is unambiguous. Run by scripts/geonames-backfill.ts.
// Pure, like places.ts: the script hands in its own pool.
//
// Stricter than a profile save's resolvePlaceText, because nobody is looking:
// the member's country must name a country, and among places sharing the
// city's name there the biggest must be more than ten times the next, so
// Hamilton, Ontario (100 times Hamilton, British Columbia) links and Portland,
// Oregon (under 10 times Portland, Maine) does not. It writes only
// member.place_id; the city text and the country value stay as the member
// left them.

import { auditIn, type Queryable } from '../audit-core';
import { GROUP_LOCK_SQL } from '../member-write-core';
import { inCountry, placesNamed, rowsOf, type Client, type Place } from './places';

export type BackfillOutcome = 'matched' | 'ambiguous' | 'unmatched';

export type BackfillCity = {
	groupId: string;
	groupSlug: string;
	city: string;
	country: string;
	outcome: BackfillOutcome;
	placeId: number | null;
	memberIds: string[];
};

export type BackfillPlan = {
	// The countries field the plan read; applyBackfill reads it again.
	countryKey: string | undefined;
	cities: BackfillCity[];
	counts: Record<BackfillOutcome, number>;
};

const DOMINANCE = 10;

function decide(
	named: Place[],
	country: string
): { outcome: BackfillOutcome; placeId: number | null } {
	const here = named.filter((p) => inCountry(p, country));
	if (!here.length) return { outcome: 'unmatched', placeId: null };
	if (here.length === 1 || here[0].population > DOMINANCE * here[1].population) {
		return { outcome: 'matched', placeId: here[0].id };
	}
	return { outcome: 'ambiguous', placeId: null };
}

// Every unlinked member with a city, grouped by group, city and country, each
// group decided once. `countryKey` is the skin's countries field, whose value
// is read from either bag; without one no country is known and nothing links.
// Reads only.
export async function planBackfill(
	client: Client,
	opts: { countryKey: string | undefined; group?: string }
): Promise<BackfillPlan> {
	const rows = await rowsOf<{
		id: string;
		group_id: string;
		slug: string;
		city: string;
		country: string | null;
	}>(
		client,
		`SELECT m.id, m.group_id, g.slug, trim(m.city) AS city,
		        trim(coalesce(m.data ->> $1::text, m.private_data ->> $1::text, '')) AS country
		   FROM member m JOIN "group" g ON g.id = m.group_id
		  WHERE m.place_id IS NULL AND trim(coalesce(m.city, '')) <> ''
		    AND ($2::text IS NULL OR g.slug = $2)
		  ORDER BY g.slug, 4, 5, m.id`,
		[opts.countryKey ?? '', opts.group ?? null]
	);
	const byCity = new Map<string, BackfillCity>();
	for (const r of rows) {
		const country = opts.countryKey ? (r.country ?? '') : '';
		const k = JSON.stringify([r.group_id, r.city, country]);
		const entry = byCity.get(k);
		if (entry) entry.memberIds.push(r.id);
		else
			byCity.set(k, {
				groupId: r.group_id,
				groupSlug: r.slug,
				city: r.city,
				country,
				outcome: 'unmatched',
				placeId: null,
				memberIds: [r.id]
			});
	}
	const counts: Record<BackfillOutcome, number> = { matched: 0, ambiguous: 0, unmatched: 0 };
	for (const c of byCity.values()) {
		Object.assign(c, decide(await placesNamed(client, c.city), c.country));
		counts[c.outcome] += c.memberIds.length;
	}
	return { countryKey: opts.countryKey, cities: [...byCity.values()], counts };
}

const ACTOR = { actorSubject: 'cli:geo-backfill', actorEmail: null };

// Writes the plan's matches: one transaction per group, under the group lock a
// profile save takes, with one audit row naming how many members it linked.
// The plan was read before that lock, so each link is written only where the
// member is still unlinked and still holds the city and country it was
// decided on; a member a save linked or relocated meanwhile is left as it is
// and not counted. An audit failure rolls its group back. Returns members
// linked.
export async function applyBackfill(
	pool: { connect(): Promise<Queryable & { release(): void }> },
	plan: BackfillPlan
): Promise<number> {
	type Batch = {
		slug: string;
		ids: string[];
		places: number[];
		cities: string[];
		countries: string[];
	};
	const groups = new Map<string, Batch>();
	for (const c of plan.cities) {
		if (c.outcome !== 'matched' || c.placeId === null) continue;
		const g = groups.get(c.groupId) ?? {
			slug: c.groupSlug,
			ids: [],
			places: [],
			cities: [],
			countries: []
		};
		for (const id of c.memberIds) {
			g.ids.push(id);
			g.places.push(c.placeId);
			g.cities.push(c.city);
			g.countries.push(c.country);
		}
		groups.set(c.groupId, g);
	}
	let total = 0;
	for (const [groupId, g] of groups) {
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(GROUP_LOCK_SQL, [groupId]);
			// The same city and country expressions planBackfill grouped on.
			const { rowCount } = await client.query(
				`UPDATE member m SET place_id = v.place_id
				   FROM unnest($2::uuid[], $3::int[], $4::text[], $5::text[]) AS v(id, place_id, city, country)
				  WHERE m.group_id = $1 AND m.id = v.id AND m.place_id IS NULL
				    AND trim(coalesce(m.city, '')) = v.city
				    AND ($6::text IS NULL
				         OR trim(coalesce(m.data ->> $6::text, m.private_data ->> $6::text, '')) = v.country)
				    AND EXISTS (SELECT 1 FROM geo_place p WHERE p.id = v.place_id)`,
				[groupId, g.ids, g.places, g.cities, g.countries, plan.countryKey ?? null]
			);
			const linked = rowCount ?? 0;
			await auditIn(client, {
				...ACTOR,
				category: 'content',
				action: 'location.backfill',
				groupId,
				groupSlug: g.slug,
				meta: { linked }
			});
			await client.query('COMMIT');
			total += linked;
		} catch (e) {
			await client.query('ROLLBACK').catch(() => {});
			throw e;
		} finally {
			client.release();
		}
	}
	return total;
}
