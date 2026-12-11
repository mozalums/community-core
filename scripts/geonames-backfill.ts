// Links existing members to places where their city and country are
// unambiguous (src/lib/server/geo/backfill.ts says when). Prints what it would
// do and writes nothing unless given --apply.
// Usage: pnpm geo:backfill [--group <slug>] [--apply]
//        deploy/run.sh geonames-backfill [--group <slug>] [--apply]
import { editableFields } from '../src/lib/server/field-schema';
import { applyBackfill, planBackfill, type BackfillCity } from '../src/lib/server/geo/backfill';
import { scriptPool } from './db';

const USAGE = 'usage: geo:backfill [--group <slug>] [--apply]';

function parseArgs(argv: string[]): { apply: boolean; group: string | undefined } {
	let apply = false;
	let group: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--apply') apply = true;
		else if (a === '--group' && argv[i + 1]) group = argv[++i];
		else throw new Error(`unexpected argument "${a}"\n${USAGE}`);
	}
	return { apply, group };
}

const where = (c: BackfillCity) =>
	`${c.groupSlug}: ${JSON.stringify(c.city)}${c.country ? `, ${JSON.stringify(c.country)}` : ''}`;

async function main() {
	const { apply, group } = parseArgs(process.argv.slice(2));
	const countryKey = editableFields().find((f) => f.options === 'countries')?.key;
	const pool = scriptPool();
	try {
		const plan = await planBackfill(pool, { countryKey, group });
		const { matched, ambiguous, unmatched } = plan.counts;
		console.log(`members: ${matched} matched, ${ambiguous} ambiguous, ${unmatched} unmatched`);
		for (const outcome of ['ambiguous', 'unmatched'] as const) {
			for (const c of plan.cities.filter((x) => x.outcome === outcome)) {
				console.log(`${outcome}\t${c.memberIds.length}\t${where(c)}`);
			}
		}
		if (!apply) {
			console.log('dry run: nothing written; pass --apply to link the matched members');
			return;
		}
		console.log(`applied: ${await applyBackfill(pool, plan)} member(s) linked`);
	} finally {
		await pool.end();
	}
}

main().catch((e) => {
	console.error('[geo:backfill] failed:', e instanceof Error ? e.message : e);
	process.exit(1);
});
