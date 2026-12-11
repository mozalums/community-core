// Fixed test identities for a dev deployment. Sign-in is a magic link, so an
// identity's only credential is its mailbox: dev's mail goes to a capture
// inbox, and an address here is a persona anyone holding that inbox's password
// can become. That is why every address is on `.test` (RFC 2606), which no
// real mailbox can hold.
//
// Two kinds of row. The login accounts are invented people a tester signs in
// as to exercise admin and member access. The cast fills the directory, and
// covers the remaining situations a tester needs (a full profile, a private
// one, a pending request). Its rows name real people, so a cast row carries
// their name, what they are publicly known for and the decade it started, and
// nothing else true: every private or contact value is visibly made up, and no
// row has a photo. A skin replaces the cast with its own `personas` table; the
// login accounts are core's on every skin, so the runbook's two sign-ins hold
// everywhere.
//
// The profile values come from the running skin, so the personas hold the
// same fields every other member of that community does, and every value
// passes the validation a profile save applies.
//
// Pure apart from the client passed in: no SvelteKit or $env imports, so
// scripts/seed.ts runs it over the script pool.

import { CITIES_BY_COUNTRY, COUNTRIES, DIALING_CODES, SIZES, YEARS } from '../data/field-options';
import { offeredSites, reduceLink, type LinkEntry } from '../links';
import type { CAST_ROLES, SkinPersona } from '../skin/schema';
import { subjectFor } from './email-change-core';
import { DEFAULT_FIELD_SCHEMA, type FieldDef } from './field-schema';
import {
	createMemberIn,
	hardPurgeMemberIn,
	updateMemberIn,
	validatePatch,
	type Actor,
	type Client,
	type GroupRef,
	type Patch
} from './member-write-core';

export const PERSONA_DOMAIN = 'example.test';

export type CastRole = (typeof CAST_ROLES)[number];
export type PersonaRole = 'admin' | CastRole;

// What the seed leaves in the database for each kind.
//   member     an active member row with the profile `profile` names
//   request    a pending access_request and no member row
//   none       no member row and no request: signs in, belongs nowhere
// And how much of that profile it fills.
//   full       every field the skin declares but the photo
//   standard   the required fields, the public-profile choice and the bio
//   minimal    the required fields alone
export type Persona = {
	role: PersonaRole;
	email: string;
	given: string;
	family: string;
	kind: 'member' | 'request' | 'none';
	profile: 'full' | 'standard' | 'minimal';
	publicProfile?: boolean;
	groupAdmin?: boolean;
	superadmin?: boolean;
	login?: true;
	knownFor?: string;
	decade?: string;
};

const at = (local: string) => `${local}@${PERSONA_DOMAIN}`;

/** The two accounts a tester signs in as. Invented people, on every skin. */
export const LOGIN_ACCOUNTS: readonly Persona[] = Object.freeze([
	{
		role: 'admin',
		email: at('admin'),
		given: 'Test',
		family: 'Admin',
		kind: 'member',
		profile: 'minimal',
		publicProfile: true,
		superadmin: true,
		groupAdmin: true,
		login: true
	},
	{
		role: 'member',
		email: at('member'),
		given: 'Test',
		family: 'Member',
		kind: 'member',
		profile: 'full',
		publicProfile: true,
		login: true
	}
] satisfies Persona[]);

const SHAPE: Record<CastRole, Pick<Persona, 'kind' | 'profile' | 'publicProfile'>> = {
	member: { kind: 'member', profile: 'standard', publicProfile: true },
	'full-profile': { kind: 'member', profile: 'full', publicProfile: true },
	'minimal-profile': { kind: 'member', profile: 'minimal' },
	'private-profile': { kind: 'member', profile: 'full', publicProfile: false },
	'pending-request': { kind: 'request', profile: 'standard' },
	'non-member': { kind: 'none', profile: 'minimal' }
};

/** A skin's cast row as a persona. The address is the row's own. */
export function castPersona(row: SkinPersona): Persona {
	const role = row.role ?? 'member';
	return {
		role,
		email: row.email,
		given: row.given,
		family: row.family,
		knownFor: row.known_for,
		decade: row.decade,
		...SHAPE[role]
	};
}

const cast = (
	given: string,
	family: string,
	known_for: string,
	decade: string,
	role?: CastRole
): Persona =>
	castPersona({
		email: at(`${given} ${family}`.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
		given,
		family,
		known_for,
		decade,
		role
	});

/** Core's cast: free and open source software leaders, developers and advocates. */
export const DEFAULT_CAST: readonly Persona[] = Object.freeze([
	cast('Larry', 'Wall', 'Perl', '1980s', 'full-profile'),
	cast('Linus', 'Torvalds', 'Linux', '1990s', 'minimal-profile'),
	cast('Guido', 'van Rossum', 'Python', '1980s'),
	cast('Brian', 'Behlendorf', 'Apache', '1990s'),
	cast('Theo', 'de Raadt', 'OpenBSD', '1990s', 'private-profile'),
	cast('Yukihiro', 'Matsumoto', 'Ruby', '1990s'),
	cast('Bruce', 'Perens', 'Debian, Open Source Definition', '1990s'),
	cast('Jeremy', 'Allison', 'Samba', '1990s'),
	cast('Eben', 'Moglen', 'Software Freedom Law Center', '2000s'),
	cast('Allison', 'Randal', 'Open Source Initiative', '1990s'),
	cast('Limor', 'Fried', 'open hardware', '2000s'),
	cast('Karen', 'Sandler', 'Software Freedom Conservancy', '2000s'),
	cast('Deb', 'Nicholson', 'Python Software Foundation', '2000s'),
	cast('Hong Phuc', 'Dang', 'FOSSASIA', '2000s', 'pending-request'),
	cast('Dennis', 'Ritchie', 'C, Unix', '1960s'),
	cast('Brian', 'Kernighan', 'Unix, AWK', '1960s'),
	cast('Bill', 'Joy', 'BSD, vi', '1970s'),
	cast('Kirk', 'McKusick', 'BSD, Fast File System', '1970s'),
	cast('Michael', 'Karels', 'BSD networking', '1980s'),
	cast('Keith', 'Bostic', 'BSD, Berkeley DB', '1970s'),
	cast('Richard', 'Stallman', 'GNU, Free Software Foundation', '1980s'),
	cast('John', 'Gilmore', 'Electronic Frontier Foundation, Cygnus', '1980s'),
	cast('Paul', 'Vixie', 'BIND, Internet Systems Consortium', '1980s'),
	cast('Tim', 'Berners-Lee', 'World Wide Web', '1980s'),
	cast('Robert', 'Cailliau', 'World Wide Web', '1980s'),
	cast('Rob', 'McCool', 'NCSA HTTPd', '1990s'),
	cast('Lou', 'Montulli', 'Lynx, Netscape', '1990s'),
	cast('Jordan', 'Hubbard', 'FreeBSD', '1990s'),
	cast('Christine', 'Peterson', 'coined "open source", Foresight Institute', '1980s', 'non-member'),
	cast('Peter', 'Eckersley', "Electronic Frontier Foundation, Let's Encrypt", '1990s')
]);

/** Every persona core seeds when the running skin brings no cast of its own. */
export const PERSONAS: readonly Persona[] = Object.freeze([...LOGIN_ACCOUNTS, ...DEFAULT_CAST]);

/**
 * The login accounts and the skin's cast, or core's when the skin has none.
 * A cast address that repeats, or that takes a login account's, is refused:
 * the seed converges one row per address, so the second would silently
 * overwrite the first.
 */
export function personasFor(skin: { personas?: readonly SkinPersona[] }): readonly Persona[] {
	const all = [
		...LOGIN_ACCOUNTS,
		...(skin.personas ? skin.personas.map(castPersona) : DEFAULT_CAST)
	];
	const seen = new Set<string>();
	for (const p of all) {
		if (seen.has(p.email)) {
			throw new Error(`persona ${p.email} appears twice; each address seeds one row`);
		}
		seen.add(p.email);
	}
	return all;
}

/** The ADMIN_SUBJECTS entries the personas need, in the form a session carries. */
export function personaAdminSubjects(): string[] {
	return LOGIN_ACCOUNTS.filter((p) => p.superadmin).map((p) => subjectFor(p.email));
}

const pick = (list: readonly string[], want: string) => (list.includes(want) ? want : list[0]);

function linksFor(f: FieldDef, slug: string): LinkEntry[] {
	const candidates = (kind: string | undefined) =>
		kind === 'website'
			? `https://example.org/${slug}`
			: kind === 'mastodon'
				? `@${slug}@example.org`
				: `example-${slug}`;
	for (const site of offeredSites(f)) {
		const c = reduceLink(site, candidates(site.kind));
		if (c.ok) return [{ site: site.id, handle: c.handle }];
	}
	return [];
}

function valueFor(f: FieldDef, p: Persona, chosenCountry: string): string | boolean | LinkEntry[] {
	const slug = p.email.slice(0, p.email.indexOf('@'));
	switch (f.role) {
		case 'name':
			return `${p.given} ${p.family}`;
		case 'givenName':
			return p.given;
		case 'familyName':
			return p.family;
		case 'email':
			return p.email;
		case 'handle':
			return slug;
		case 'publicProfile':
			return p.publicProfile ?? false;
		case 'affiliation':
			// A cast row names a real person, so it claims no tie to this community.
			return p.knownFor === undefined;
		case 'tenureStart':
			return f.options === 'years' ? pick(YEARS, '2012') : '2012';
		case 'tenureEnd':
			return f.options === 'years' ? pick(YEARS, '2020') : '2020';
	}
	switch (f.options) {
		case 'countries':
			return chosenCountry;
		// A seeded place is its text alone; `pnpm geo:backfill` links it.
		case 'cities':
		case 'places':
			return CITIES_BY_COUNTRY[chosenCountry]?.[0] ?? 'Toronto';
		case 'years':
			return pick(YEARS, '2015');
		case 'sizes':
			return pick(SIZES, 'M');
		case 'dialingCodes':
			return DIALING_CODES.find((c) => c.endsWith('+1 Canada')) ?? DIALING_CODES[0];
	}
	switch (f.type) {
		case 'checkbox':
			return true;
		case 'links':
			return linksFor(f, slug);
		case 'url':
			return `https://example.org/${slug}`;
		case 'email':
			return p.email;
		case 'year':
			return '2015';
		case 'longtext':
			return about(p);
		default:
			return `Example ${f.label}`;
	}
}

function about(p: Persona): string {
	return p.knownFor === undefined
		? `${p.given} ${p.family} is a test account (${p.role}). Every word here is invented.`
		: `Known for ${p.knownFor}, which started in the ${p.decade}. ` +
				'Every other value in this profile is invented.';
}

// Fields a full profile leaves empty: the photo URL names an uploaded avatar,
// which a seed has no bytes for, so a value there would render a broken image.
const NEVER_FILLED: ReadonlySet<string | undefined> = new Set(['avatar']);

function wanted(f: FieldDef, p: Persona): boolean {
	if (NEVER_FILLED.has(f.role)) return false;
	if (p.profile === 'full') return true;
	if (f.role === 'publicProfile') return p.publicProfile !== undefined;
	if (p.profile === 'standard' && f.role === 'bio') return true;
	return (
		f.required === true ||
		f.role === 'email' ||
		f.role === 'name' ||
		f.role === 'givenName' ||
		f.role === 'familyName'
	);
}

/**
 * The complete patch for a persona: every field the skin declares, with a
 * value where the persona's profile fills it and an empty one elsewhere, so
 * an update converges a tester's edits back to the seeded state.
 */
export function personaPatch(
	p: Persona,
	schema: readonly FieldDef[] = DEFAULT_FIELD_SCHEMA
): Patch {
	const countryField = schema.find((f) => f.options === 'countries');
	const country =
		countryField && wanted(countryField, p) ? pick(COUNTRIES, 'Canada') : (COUNTRIES[0] ?? '');
	const patch: Patch = {};
	for (const f of schema) {
		if (NEVER_FILLED.has(f.role)) continue;
		const empty = f.type === 'checkbox' ? false : f.type === 'links' ? [] : '';
		patch[f.key] = wanted(f, p) ? valueFor(f, p, country) : empty;
	}
	return validatePatch(patch, { writer: 'system', mayWritePrivate: true, schema });
}

const ACTOR: Actor = { actorSubject: 'cli:seed', actorEmail: null };

/**
 * Write every persona into the group, converging each to its seeded state.
 * Runs inside the caller's transaction.
 */
export async function seedPersonasIn(
	client: Client,
	group: GroupRef,
	opts: { recordPrivateValues: boolean },
	personas: readonly Persona[] = PERSONAS
): Promise<void> {
	for (const p of personas) {
		if (p.kind !== 'member') {
			// A tester may have approved the request; the seeded state has no row.
			const { rows } = await client.query<{ id: string }>(
				`SELECT id FROM member WHERE group_id = $1 AND email = $2`,
				[group.id, p.email]
			);
			for (const r of rows)
				await hardPurgeMemberIn(client, { group, actor: ACTOR, memberId: r.id });
		}
		if (p.kind !== 'request') {
			await client.query(
				`DELETE FROM access_request WHERE group_id = $1 AND email = $2 AND status = 'pending'`,
				[group.id, p.email]
			);
		}
		if (p.groupAdmin) {
			await client.query(
				`INSERT INTO group_admin (group_id, ident_subject, email)
				 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				[group.id, subjectFor(p.email), p.email]
			);
		}

		const patch = personaPatch(p);
		if (p.kind === 'request') {
			const data: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(patch)) {
				if (typeof v === 'boolean') data[k] = v ? 'TRUE' : 'FALSE';
				else if (Array.isArray(v) ? v.length : v) data[k] = v;
			}
			await client.query(
				`INSERT INTO access_request (group_id, email, name, data)
				 VALUES ($1, $2, $3, $4::jsonb)
				 ON CONFLICT (group_id, email) WHERE status = 'pending'
				 DO UPDATE SET name = EXCLUDED.name, data = EXCLUDED.data`,
				[group.id, p.email, `${p.given} ${p.family}`, JSON.stringify(data)]
			);
			continue;
		}
		if (p.kind !== 'member') continue;

		const created = await createMemberIn(client, {
			group,
			actor: ACTOR,
			recordPrivateValues: opts.recordPrivateValues,
			email: p.email,
			values: patch,
			meta: { seed: 'personas' }
		});
		if (created) continue;
		const { rows } = await client.query<{ id: string }>(
			`SELECT id FROM member WHERE group_id = $1 AND email = $2`,
			[group.id, p.email]
		);
		await updateMemberIn(client, {
			group,
			actor: ACTOR,
			recordPrivateValues: opts.recordPrivateValues,
			memberId: rows[0].id,
			patch,
			authority: { admin: true },
			writer: 'system'
		});
	}
}

/**
 * Refuses a data reset anywhere but a deployment that declared itself dev.
 * deploy/run.sh checks the same thing before the container starts; this is
 * the copy that holds for someone running the script by another route.
 */
export function assertResetAllowed(env: Record<string, string | undefined>): void {
	if (env.LOREM_ENVIRONMENT !== 'dev') {
		throw new Error(
			`seed --reset deletes every member, request and audit row, so it runs only where ` +
				`LOREM_ENVIRONMENT=dev (found ${JSON.stringify(env.LOREM_ENVIRONMENT ?? null)}).`
		);
	}
}

/**
 * Empty every table the migrations created, keeping the schema and its
 * migration history: a reset is a data operation, and re-running migrations
 * that need the app stopped would turn it into a maintenance window.
 */
export async function resetDataIn(client: Client): Promise<string[]> {
	const { rows } = await client.query<{ name: string }>(
		`SELECT quote_ident(tablename) AS name FROM pg_tables
		  WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'
		  ORDER BY tablename`
	);
	const tables = rows.map((r) => r.name);
	if (tables.length) await client.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
	return tables;
}
