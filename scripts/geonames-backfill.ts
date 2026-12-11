// Links existing members to places where their Other place or city, with
// their country, is unambiguous (src/lib/server/geo/backfill.ts says when).
// Prints what it would do and writes nothing unless given --apply.
// Usage: pnpm geo:backfill [--group <slug>] [--other-field <key>] [--apply]
//        deploy/run.sh geonames-backfill [--group <slug>] [--other-field <key>] [--apply]
import { editableFields, isMembersVisibleKey, promotedKeys } from '../src/lib/server/field-schema';
import {
	applyBackfillBySource,
	planBackfill,
	type BackfillCity,
	type BackfillSource
} from '../src/lib/server/geo/backfill';
import { scriptPool } from './db';

const USAGE = 'usage: geo:backfill [--group <slug>] [--other-field <key>] [--apply]';

// The key of the free-text "Other place" field legacy skins pair with their
// city list.
const DEFAULT_OTHER_FIELD = 'town';

function parseArgs(argv: string[]): { apply: boolean; group?: string; otherField: string } {
	let apply = false;
	let group: string | undefined;
	let otherField = DEFAULT_OTHER_FIELD;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--apply') apply = true;
		else if (a === '--group' && argv[i + 1]) group = argv[++i];
		else if (a === '--other-field' && argv[i + 1]) otherField = argv[++i];
		else throw new Error(`unexpected argument "${a}"\n${USAGE}`);
	}
	return { apply, group, otherField };
}

const SOURCE: Record<BackfillSource, string> = { other: 'Other place', city: 'city' };

const where = (c: BackfillCity) =>
	`${c.groupSlug}: ${JSON.stringify(c.text)}${c.country ? `, ${JSON.stringify(c.country)}` : ''}`;

async function main() {
	const { apply, group, otherField } = parseArgs(process.argv.slice(2));
	const fields = editableFields();
	const countryKey = fields.find((f) => f.options === 'countries')?.key;
	// Only a free-text field is an Other place: one the skin lacks, or one with
	// an option list, leaves the city as the only text tried.
	const other = fields.find((f) => f.key === otherField && f.type === 'text' && !f.options);
	if (!other) console.log(`no free-text field "${otherField}" in this skin: trying the city alone`);
	const cityKeys = promotedKeys('city');
	const cityKey = cityKeys.length === 1 ? cityKeys[0] : undefined;
	const pool = scriptPool();
	try {
		const plan = await planBackfill(pool, {
			countryKey,
			otherKey: other?.key,
			cityKey,
			cityPrivate: cityKey ? !isMembersVisibleKey(cityKey) : false,
			group
		});
		const { matched, ambiguous, unmatched } = plan.counts;
		console.log(
			`members: ${matched} matched (${plan.matchedBy.other} from Other place, ` +
				`${plan.matchedBy.city} from city), ${ambiguous} ambiguous, ${unmatched} unmatched`
		);
		for (const outcome of ['ambiguous', 'unmatched'] as const) {
			for (const c of plan.cities.filter((x) => x.outcome === outcome)) {
				console.log(`${outcome}\t${SOURCE[c.source]}\t${c.memberIds.length}\t${where(c)}`);
			}
		}
		if (!apply) {
			console.log('dry run: nothing written; pass --apply to link the matched members');
			return;
		}
		const linked = await applyBackfillBySource(pool, plan);
		console.log(
			`applied: ${linked.other + linked.city} member(s) linked ` +
				`(${linked.other} from Other place, ${linked.city} from city)`
		);
	} finally {
		await pool.end();
	}
}

main().catch((e) => {
	console.error('[geo:backfill] failed:', e instanceof Error ? e.message : e);
	process.exit(1);
});
