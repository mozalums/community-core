// Links members saved before the place picker existed to the place their
// stored location names, where that is unambiguous. Run by
// scripts/geonames-backfill.ts. Pure, like places.ts: the script hands in its
// own pool and the skin's keys.
//
// Two texts are tried in order: the free-text "Other place" a legacy skin
// pairs with its city list, then the city. A skin whose city was a short list
// made members pick the nearest listed city and type where they live in the
// Other place, so that text, when it resolves, is the better answer, and the
// city copies are rewritten to it; the Other place itself and the country
// value are never written. A link from the city leaves every text as stored.
//
// Stricter than a profile save's resolvePlaceText, because nobody is looking:
// the member's country must name a country, and among places sharing the
// text's name there the biggest must be more than ten times the next, so
// Hamilton, Ontario (100 times Hamilton, British Columbia) links and Portland,
// Oregon (under 10 times Portland, Maine) does not.

import { auditIn } from '../audit-core';
import { GROUP_LOCK_SQL } from '../member-write-core';
import { inCountry, placesNamed, rowsOf, type Client, type Place } from './places';

export type BackfillOutcome = 'matched' | 'ambiguous' | 'unmatched';
export type BackfillSource = 'other' | 'city';

export type BackfillCity = {
	groupId: string;
	groupSlug: string;
	city: string;
	other: string;
	country: string;
	outcome: BackfillOutcome;
	// The text the outcome is about: the one that matched, or the last one
	// tried when none did.
	source: BackfillSource;
	text: string;
	placeId: number | null;
	memberIds: string[];
};

// The skin keys a plan reads. applyBackfill reads the same ones again under
// the lock, so a plan cannot be applied with a different reading.
export type BackfillKeys = {
	countryKey: string | undefined;
	// The Other place field, or undefined to try the city alone.
	otherKey?: string;
	// The field whose value the city column copies, and whether it is stored
	// in private_data; an Other place match rewrites it with the column.
	cityKey?: string;
	cityPrivate?: boolean;
};

export type BackfillPlan = Required<Pick<BackfillKeys, 'cityPrivate'>> &
	Omit<BackfillKeys, 'cityPrivate'> & {
		cities: BackfillCity[];
		counts: Record<BackfillOutcome, number>;
		matchedBy: Record<BackfillSource, number>;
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

// The same text, country and Other place expressions applyBackfill
// revalidates against, so a plan and its write read one location.
const valueSql = (key: string) =>
	`trim(coalesce(m.data ->> ${key}::text, m.private_data ->> ${key}::text, ''))`;

// Every unlinked member with a city or an Other place, grouped by group,
// city, Other place and country, each group decided once. Without a
// countries field no country is known and nothing links. Reads only.
export async function planBackfill(
	client: Client,
	opts: BackfillKeys & { group?: string }
): Promise<BackfillPlan> {
	const rows = await rowsOf<{
		id: string;
		group_id: string;
		slug: string;
		city: string;
		other: string;
		country: string;
	}>(
		client,
		`SELECT m.id, m.group_id, g.slug, trim(coalesce(m.city, '')) AS city,
		        CASE WHEN $3::text IS NULL THEN '' ELSE ${valueSql('$3')} END AS other,
		        ${valueSql('$1')} AS country
		   FROM member m JOIN "group" g ON g.id = m.group_id
		  WHERE m.place_id IS NULL
		    AND (trim(coalesce(m.city, '')) <> ''
		         OR ($3::text IS NOT NULL AND ${valueSql('$3')} <> ''))
		    AND ($2::text IS NULL OR g.slug = $2)
		  ORDER BY g.slug, 4, 5, 6, m.id`,
		[opts.countryKey ?? '', opts.group ?? null, opts.otherKey ?? null]
	);
	const byLocation = new Map<string, BackfillCity>();
	for (const r of rows) {
		const country = opts.countryKey ? r.country : '';
		const k = JSON.stringify([r.group_id, r.city, r.other, country]);
		const entry = byLocation.get(k);
		if (entry) entry.memberIds.push(r.id);
		else
			byLocation.set(k, {
				groupId: r.group_id,
				groupSlug: r.slug,
				city: r.city,
				other: r.other,
				country,
				outcome: 'unmatched',
				source: 'city',
				text: r.city,
				placeId: null,
				memberIds: [r.id]
			});
	}
	const counts: Record<BackfillOutcome, number> = { matched: 0, ambiguous: 0, unmatched: 0 };
	const matchedBy: Record<BackfillSource, number> = { other: 0, city: 0 };
	for (const c of byLocation.values()) {
		const tries = (
			[
				['other', c.other],
				['city', c.city]
			] as const
		).filter(([, text]) => text);
		for (const [source, text] of tries) {
			Object.assign(c, { source, text }, decide(await placesNamed(client, text), c.country));
			if (c.outcome === 'matched') break;
		}
		counts[c.outcome] += c.memberIds.length;
		if (c.outcome === 'matched') matchedBy[c.source] += c.memberIds.length;
	}
	return {
		countryKey: opts.countryKey,
		otherKey: opts.otherKey,
		cityKey: opts.cityKey,
		cityPrivate: opts.cityPrivate ?? false,
		cities: [...byLocation.values()],
		counts,
		matchedBy
	};
}

const ACTOR = { actorSubject: 'cli:geo-backfill', actorEmail: null };

// Writes the plan's matches: one transaction per group, under the group lock a
// profile save takes, with one audit row naming how many members it linked
// from each source. The plan was read before that lock, so each link is
// written only where the member is still unlinked and still holds the city,
// Other place and country it was decided on; a member a save linked or
// relocated meanwhile is left as it is and not counted. An audit failure
// rolls its group back. Returns members linked, by source.
export async function applyBackfillBySource(
	pool: { connect(): Promise<Client & { release(): void }> },
	plan: BackfillPlan
): Promise<Record<BackfillSource, number>> {
	type Batch = {
		slug: string;
		ids: string[];
		places: number[];
		cities: string[];
		others: string[];
		countries: string[];
		sources: BackfillSource[];
	};
	const groups = new Map<string, Batch>();
	for (const c of plan.cities) {
		if (c.outcome !== 'matched' || c.placeId === null) continue;
		const g = groups.get(c.groupId) ?? {
			slug: c.groupSlug,
			ids: [],
			places: [],
			cities: [],
			others: [],
			countries: [],
			sources: []
		};
		for (const id of c.memberIds) {
			g.ids.push(id);
			g.places.push(c.placeId);
			g.cities.push(c.city);
			g.others.push(c.other);
			g.countries.push(c.country);
			g.sources.push(c.source);
		}
		groups.set(c.groupId, g);
	}
	const total: Record<BackfillSource, number> = { other: 0, city: 0 };
	// Only an Other place match rewrites the city: the column, and the field
	// it copies in whichever bag the skin stores that field.
	const fromOther = `v.source = 'other'`;
	const cityIn = (bag: 'data' | 'private_data', isPrivate: boolean) =>
		`CASE WHEN ${fromOther} AND $9::text IS NOT NULL AND ${isPrivate ? '' : 'NOT '}$10::boolean
		      THEN jsonb_set(coalesce(m.${bag}, '{}'::jsonb), ARRAY[$9::text], to_jsonb(p.name))
		      ELSE m.${bag} END`;
	for (const [groupId, g] of groups) {
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(GROUP_LOCK_SQL, [groupId]);
			const { rows } = await client.query(
				`UPDATE member m SET place_id = v.place_id,
				        city = CASE WHEN ${fromOther} THEN p.name ELSE m.city END,
				        data = ${cityIn('data', false)},
				        private_data = ${cityIn('private_data', true)}
				   FROM unnest($2::uuid[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[])
				          AS v(id, place_id, city, other, country, source)
				   JOIN geo_place p ON p.id = v.place_id
				  WHERE m.group_id = $1 AND m.id = v.id AND m.place_id IS NULL
				    AND trim(coalesce(m.city, '')) = v.city
				    AND ($8::text IS NULL OR ${valueSql('$8')} = v.other)
				    AND ($11::text IS NULL OR ${valueSql('$11')} = v.country)
				RETURNING v.source`,
				[
					groupId,
					g.ids,
					g.places,
					g.cities,
					g.others,
					g.countries,
					g.sources,
					plan.otherKey ?? null,
					plan.cityKey ?? null,
					plan.cityPrivate,
					plan.countryKey ?? null
				]
			);
			const linked: Record<BackfillSource, number> = { other: 0, city: 0 };
			for (const r of rows as { source: BackfillSource }[]) linked[r.source]++;
			await auditIn(client, {
				...ACTOR,
				category: 'content',
				action: 'location.backfill',
				groupId,
				groupSlug: g.slug,
				meta: { linked: linked.other + linked.city, fromOther: linked.other, fromCity: linked.city }
			});
			await client.query('COMMIT');
			total.other += linked.other;
			total.city += linked.city;
		} catch (e) {
			await client.query('ROLLBACK').catch(() => {});
			throw e;
		} finally {
			client.release();
		}
	}
	return total;
}

// applyBackfillBySource's total.
export async function applyBackfill(
	pool: { connect(): Promise<Client & { release(): void }> },
	plan: BackfillPlan
): Promise<number> {
	const { other, city } = await applyBackfillBySource(pool, plan);
	return other + city;
}
