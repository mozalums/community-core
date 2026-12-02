// Dev seed: the skin's default group + a handful of invented sample members +
// the superadmin (from ADMIN_SUBJECTS) as a group_admin. Idempotent —
// re-running upserts.
//
//   pnpm seed                 group, sample members, ADMIN_SUBJECTS as group admins
//   pnpm seed --personas      and the @example.test login accounts and cast,
//                             the cast from the skin's `personas` when it has one
//   pnpm seed --reset         empty every table first, then all of the above;
//                             refused unless LOREM_ENVIRONMENT=dev
import { recordPrivateValuesFrom } from '../src/lib/server/audit-core';
import { migrateGated } from '../src/lib/server/migrations';
import {
	assertResetAllowed,
	personaAdminSubjects,
	personasFor,
	resetDataIn,
	seedPersonasIn
} from '../src/lib/server/personas';
import { currentSkin } from '../src/lib/skin/load';
import { scriptPool } from './db';

const USAGE = 'usage: seed [--personas] [--reset]';
const args = process.argv.slice(2);
for (const a of args) {
	if (a !== '--personas' && a !== '--reset') {
		console.error(`[seed] unknown argument ${JSON.stringify(a)}\n${USAGE}`);
		process.exit(2);
	}
}
const reset = args.includes('--reset');
const personas = reset || args.includes('--personas');
if (reset) {
	try {
		assertResetAllowed(process.env);
	} catch (e) {
		console.error(`[seed] ${(e as Error).message}`);
		process.exit(3);
	}
}

const pool = scriptPool();

const SAMPLE_MEMBERS = [
	{
		email: 'ada@example.org',
		name: 'Ada Example',
		city: 'San Francisco',
		links: [{ site: 'linkedin', handle: 'example-ada' }]
	},
	{
		email: 'bruno@example.org',
		name: 'Bruno Sample',
		city: 'Berlin',
		links: [{ site: 'linkedin', handle: 'example-bruno' }]
	},
	{
		email: 'chen@example.org',
		name: 'Chen Placeholder',
		city: 'Toronto',
		links: [{ site: 'linkedin', handle: 'example-chen' }]
	},
	{
		email: 'dara@example.org',
		name: 'Dara Fixture',
		city: 'San Francisco',
		links: [{ site: 'linkedin', handle: 'example-dara' }]
	},
	{
		email: 'eli@example.org',
		name: 'Eli Testcase',
		city: 'Boston',
		links: [{ site: 'linkedin', handle: 'example-eli' }]
	}
];

// Under the skin's links field, when it has one.
function linksData(links: { site: string; handle: string }[]): Record<string, unknown> {
	const field = currentSkin().skin.fields.find((f) => f.type === 'links');
	return field ? { [field.key]: links } : {};
}

async function main() {
	// Resolved before anything is written, so a table the seed refuses leaves
	// the database as it was rather than emptied by --reset.
	const table = personas ? personasFor(currentSkin().skin) : [];
	await migrateGated(pool, process.env.LOREM_WRITERS_STOPPED);

	if (reset) {
		const emptied = await withClient((c) => resetDataIn(c));
		console.log(`reset: emptied ${emptied.length} tables`);
	}

	const { site } = currentSkin().skin;
	const landingMd = [`# ${site.name}`, '', "A place to see what's happening here.", ''].join('\n');

	const g = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name, landing_md)
		   VALUES ($1, $2, $3)
		 ON CONFLICT (slug) DO UPDATE SET
		   name = EXCLUDED.name,
		   -- don't clobber an admin-edited landing page on re-seed
		   landing_md = COALESCE("group".landing_md, EXCLUDED.landing_md),
		   updated_at = now()
		 RETURNING id`,
		[site.default_group, site.name, landingMd]
	);
	const groupId = g.rows[0].id;
	console.log(`group ${site.default_group}: ${groupId}`);

	for (const m of SAMPLE_MEMBERS) {
		await pool.query(
			`INSERT INTO member (group_id, email, name, city, data)
			   VALUES ($1, $2, $3, $4, $5::jsonb)
			 ON CONFLICT (group_id, email) DO UPDATE
			   SET name = EXCLUDED.name, city = EXCLUDED.city,
			       data = member.data || EXCLUDED.data, status = 'active'`,
			[groupId, m.email, m.name, m.city, JSON.stringify(linksData(m.links))]
		);
	}
	console.log(`members upserted: ${SAMPLE_MEMBERS.length}`);

	const admins = (process.env.ADMIN_SUBJECTS ?? '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	for (const subject of admins) {
		await pool.query(
			`INSERT INTO group_admin (group_id, ident_subject)
			   VALUES ($1, $2) ON CONFLICT DO NOTHING`,
			[groupId, subject]
		);
	}
	console.log(
		admins.length
			? `group_admin seeded: ${admins.join(', ')}`
			: 'group_admin: none (ADMIN_SUBJECTS empty) — superadmin still works via env'
	);

	if (!personas) return;
	await withClient((c) =>
		seedPersonasIn(
			c,
			{ id: groupId, slug: site.default_group },
			{ recordPrivateValues: recordPrivateValuesFrom(process.env) },
			table
		)
	);
	for (const p of table) console.log(`persona ${p.role}: ${p.email}`);
	const missing = personaAdminSubjects().filter((s) => !admins.includes(s));
	if (missing.length) {
		console.warn(
			`[seed] ADMIN_SUBJECTS lacks ${missing.join(', ')}: the admin login account is a group ` +
				'admin but no superadmin until the app runs with it listed.'
		);
	}
}

async function withClient<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		const out = await fn(client);
		await client.query('COMMIT');
		return out;
	} catch (e) {
		await client.query('ROLLBACK').catch(() => {});
		throw e;
	} finally {
		client.release();
	}
}

main()
	.then(async () => {
		await pool.end();
		process.exit(0);
	})
	.catch(async (e) => {
		console.error('[seed] failed:', e);
		await pool.end().catch(() => {});
		process.exit(1);
	});
