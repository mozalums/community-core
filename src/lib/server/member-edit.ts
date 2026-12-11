// Profile editing: the edit form's values, read from the member row, and the
// save, which goes through member-write.ts like every other member write.
//
// Which fields are editable, their labels and order, come from the field
// schema. Email is intentionally NOT editable — it's the identity key used to
// match logins to a member.

import {
	AFFILIATIONS,
	AFFILIATION_CONTROL_PREFIX,
	OTHER_AFFILIATION_CONTROL,
	OTHER_AFFILIATION_KEY,
	PUBLIC_PROFILE_CONTROL,
	PUBLIC_PROFILE_KEY,
	isChecked
} from '$lib/server/affiliations';
import {
	editableFields,
	ownValue,
	promotedKeys,
	type OptionSet,
	type PromotedColumn
} from '$lib/server/field-schema';
import {
	MemberWriteError,
	setUsernameIn,
	updateMember,
	type Authority,
	type Patch
} from '$lib/server/member-write';
import { USERNAME_CONTROL, checkUsername, spendUsernameChange } from '$lib/server/usernames';
import { offeredSites, storedLinks, type LinkEntry, type SiteDef } from '$lib/links';
import { query } from '$lib/server/postgres';
import { findPlace, placeLabel, resolvePlaceText, type Place } from '$lib/server/geo/places';
import type { Member, MemberWithPrivate, Actor } from '$lib/server/members';
import type { Group } from '$lib/server/groups';

export type EditField = {
	name: string;
	label: string;
	value: string;
	multiline?: boolean;
	private?: boolean;
	bio?: boolean;
	placeholder?: string;
	options?: OptionSet;
	required?: boolean;
	url?: boolean;
	// A links field: the sites it offers and the member's entries.
	links?: { sites: SiteDef[]; entries: LinkEntry[] };
};
export type FieldSpec = {
	// The field-schema key, which is also the form control's name.
	name: string;
	label: string;
	multiline?: boolean;
	// Private fields are edited in a separate section and only shown to admins on
	// the profile.
	private?: boolean;
	// The bio-role field, which the form sets apart at the top whatever its key.
	bio?: boolean;
	placeholder?: string;
	// The built-in list the control offers as a select; a free-text control
	// without one. Declared by the skin, like `required`: neither is ever
	// inferred from the key, which a skin spells as it likes.
	options?: OptionSet;
	// The control refuses an empty answer.
	required?: boolean;
	// A `type: url` field, which the form offers as a URL input.
	url?: boolean;
	// A `type: links` field's sites, in menu order.
	links?: SiteDef[];
};

// The profile form's text fields, in schema order. Shared with the
// membership-request form (requests.ts).
export function editableFor(): FieldSpec[] {
	return editableFields().map((f) => ({
		name: f.key,
		label: f.label,
		multiline: f.type === 'longtext' || f.type === 'list' || undefined,
		private: f.visibility === 'private' || undefined,
		bio: f.role === 'bio' || undefined,
		placeholder: f.placeholder,
		options: f.options,
		required: f.required || undefined,
		url: f.type === 'url' || undefined,
		links: f.type === 'links' ? offeredSites(f) : undefined
	}));
}

// The form field names, in order.
export const EDITABLE_NAMES = editableFor().map((f) => f.name);

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function valuesOf(member: MemberWithPrivate): Record<string, unknown> {
	return { ...member.privateData, ...member.data };
}

const asText = (v: unknown) => (v == null ? '' : String(v));

// The typed columns the form can rebuild on save, each from the fields naming it.
const TYPED: readonly Exclude<PromotedColumn, 'email'>[] = ['name', 'city'];

// A member whose typed column has none of its fields stored (a sheet row that
// carried a "Full Name" rather than First and Last) gets that column's form
// controls filled from the typed value, so the form shows a name to edit. Two
// fields split at the first space, as the old editor did for first + last; one
// takes the whole value. A column with any field stored is left alone: filling
// the missing one from the joined value would join that part twice on save.
function typedFallbacks(
	member: MemberWithPrivate,
	values: Record<string, unknown>
): Record<string, string> {
	const editable = new Set(EDITABLE_NAMES);
	const out: Record<string, string> = {};
	for (const c of TYPED) {
		const keys = promotedKeys(c).filter((k) => editable.has(k));
		const full = (member[c] ?? '').trim();
		if (!full || !keys.length || keys.some((k) => asText(ownValue(values, k)).trim())) continue;
		if (keys.length === 2) {
			const sp = full.indexOf(' ');
			out[keys[0]] = sp > 0 ? full.slice(0, sp) : full;
			out[keys[1]] = sp > 0 ? full.slice(sp + 1) : '';
		} else {
			out[keys[0]] = full;
		}
	}
	return out;
}

// The skin's place field and the country field it derives, when it has one.
export function placeFields(): { place: FieldSpec; country: FieldSpec | undefined } | null {
	const specs = editableFor();
	const place = specs.find((f) => f.options === 'places');
	return place ? { place, country: specs.find((f) => f.options === 'countries') } : null;
}

// Current editable values for a member, every editable field, keyed by field.
// Beside a place field the country is the place's and has no control.
export function readEditFields(member: MemberWithPrivate): EditField[] {
	const values = valuesOf(member);
	const fallback = typedFallbacks(member, values);
	const derived = placeFields()?.country?.name;
	return editableFor()
		.filter((f) => f.name !== derived)
		.map((f) => ({
			name: f.name,
			label: f.label,
			value: f.links ? '' : asText(ownValue(values, f.name)) || (ownValue(fallback, f.name) ?? ''),
			multiline: f.multiline,
			private: f.private,
			bio: f.bio,
			placeholder: f.placeholder,
			options: f.options,
			required: f.required,
			url: f.url,
			...(f.links
				? { links: { sites: f.links, entries: storedLinks(ownValue(values, f.name)) } }
				: {})
		}));
}

// The member's linked place as the picker shows it, or null. Its coordinates
// stay on the server.
export async function readPlace(memberId: string): Promise<{ id: number; label: string } | null> {
	const { rows } = await query<{
		id: number;
		name: string;
		admin1Name: string;
		countryName: string;
	}>(
		`SELECT p.id, p.name, p.admin1_name AS "admin1Name", p.country_name AS "countryName"
		   FROM member m JOIN geo_place p ON p.id = m.place_id
		  WHERE m.id = $1`,
		[memberId]
	);
	return rows[0] ? { id: rows[0].id, label: placeLabel(rows[0]) } : null;
}

export type AffiliationState = {
	checks: Record<string, boolean>;
	other: string;
	publicProfile: boolean;
};

// The member's affiliation checkboxes + free-text "Other" + the public-profile
// opt-in. Missing values read as unchecked / empty.
export function readAffiliations(member: Pick<Member, 'data'>): AffiliationState {
	const get = (key: string) => ownValue(member.data, key);
	const checks: Record<string, boolean> = {};
	for (const a of AFFILIATIONS) checks[a.key] = isChecked(get(a.key));
	return {
		checks,
		other: OTHER_AFFILIATION_KEY ? asText(get(OTHER_AFFILIATION_KEY)).trim() : '',
		publicProfile: PUBLIC_PROFILE_KEY ? isChecked(get(PUBLIC_PROFILE_KEY)) : false
	};
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type ProfileUpdate = {
	// field key → value, every text field the form submitted. Passed through
	// whole, so a name the schema does not know is refused rather than dropped.
	updates: Record<string, string>;
	// links field key → its rows in order. A field is here when the form
	// carried it, so an empty list removes every link.
	links?: Record<string, LinkEntry[]>;
	// affiliation key → checked. A known box absent here is unticked.
	checks: Record<string, boolean>;
	other: string;
	publicProfile: boolean;
	// place field key → the geo_place id the picker posted beside its text.
	places?: Record<string, string>;
	// Set by saveMemberProfile: the place field whose text was saved as typed,
	// matching no place.
	unmatchedPlace?: string;
	// Set by saveMemberProfile once a posted place id is found to name a
	// place, so a save refused for another field hands the pick back as a pick
	// rather than as its now ambiguous name.
	pickedPlace?: { field: string; id: number; label: string };
};

// The form's controls as one patch: text fields, every affiliation checkbox
// (an unticked box is absent from a form post, so absent means false), the
// free-text "Other" and the public-profile opt-in.
export function profilePatch(u: ProfileUpdate): Patch {
	const patch: Patch = Object.assign(ownKeys<Patch[string]>(), u.updates, u.links ?? {});
	for (const a of AFFILIATIONS) patch[a.key] = false;
	for (const [key, on] of Object.entries(u.checks)) patch[key] = on;
	if (OTHER_AFFILIATION_KEY) patch[OTHER_AFFILIATION_KEY] = u.other;
	if (PUBLIC_PROFILE_KEY) patch[PUBLIC_PROFILE_KEY] = u.publicProfile;
	return patch;
}

// Posted names are attacker-chosen. On an ordinary object, assigning to
// `__proto__` runs the inherited setter instead of creating a key, so the name
// never reaches validation and the save commits without it. A null-prototype
// record keeps every name as its own key.
const ownKeys = <T>(): Record<string, T> => Object.create(null);

// Every control the form posted. A text field posts under its key; a ticked
// affiliation box as aff_<key>, an unticked one as nothing; the free-text
// "Other" and the public-profile box under fixed names, whose fields the skin
// keys as it likes and profilePatch finds by role. Nothing is filtered here: a
// name the field schema does not know reaches the write path and is refused
// there, and so does a fixed name on a skin with no field in that role.
export function formUpdate(form: FormData): ProfileUpdate {
	const links: Record<string, LinkEntry[]> = ownKeys();
	const u: ProfileUpdate = {
		updates: ownKeys(),
		links,
		checks: ownKeys(),
		other: '',
		publicProfile: false,
		places: ownKeys()
	};
	const rows: Record<string, { sites: string[]; handles: string[] }> = ownKeys();
	for (const [name, v] of form) {
		const value = typeof v === 'string' ? v.trim() : '';
		const place = PLACE_CONTROL.exec(name);
		if (place) {
			u.places![place[1]] = value;
			continue;
		}
		const link = LINK_CONTROL.exec(name);
		if (link) {
			const r = (rows[link[1]] ??= { sites: [], handles: [] });
			if (link[2] === 'site') r.sites.push(value);
			else if (link[2] === 'handle') r.handles.push(value);
			continue;
		}
		if (name.startsWith(AFFILIATION_CONTROL_PREFIX)) {
			u.checks[name.slice(AFFILIATION_CONTROL_PREFIX.length)] = true;
		} else if (name === OTHER_AFFILIATION_CONTROL && OTHER_AFFILIATION_KEY) u.other = value;
		else if (name === PUBLIC_PROFILE_CONTROL && PUBLIC_PROFILE_KEY) u.publicProfile = true;
		else u.updates[name] = value;
	}
	for (const [key, r] of Object.entries(rows)) links[key] = linkRows(r.sites, r.handles);
	return u;
}

// A links field's controls: `<key>:site` and `<key>:handle` once per row, in
// order, and `<key>:links` always. No field key holds a colon.
const LINK_CONTROL = /^([^:]+):(site|handle|links)$/;
// A place field's chosen id rides beside its text as `<key>:place`.
const PLACE_CONTROL = /^([^:]+):place$/;
const PG_INT_MAX = 2_147_483_647;

// Settles a posted place field: the patch to write over the posted one (the
// place's own name for the text, its country for the country field) and the
// id to store. A posted id must name a place, whatever the text beside it
// says, empty included; text with no id is linked only where
// resolvePlaceText finds one place it can mean, and is otherwise kept as
// typed, unlinked, so a member is never stopped from saving where they live.
// An empty field with no id clears the place and the country with it. The
// posted values in `u` stay as posted, for a refused save to echo. Returns
// undefined when the form carried no place field, which leaves
// member.place_id alone.
async function settlePlace(
	group: Pick<Group, 'id'>,
	memberId: string,
	u: ProfileUpdate
): Promise<{ placeId: number | null; patch: Record<string, string> } | undefined> {
	const pf = placeFields();
	// A place control for any other field is a name no form renders: refused,
	// as every unknown name is.
	for (const k of Object.keys(u.places ?? {})) {
		if (k !== pf?.place.name) throw new MemberWriteError(400, `unknown field "${k}:place"`);
	}
	if (!pf) return undefined;
	const key = pf.place.name;
	const db = { query };
	const posted = u.places && Object.hasOwn(u.places, key) ? u.places[key].trim() : '';
	let place: Place | null = null;
	if (posted) {
		const id = /^[1-9]\d{0,9}$/.test(posted) ? Number(posted) : 0;
		place = id && id <= PG_INT_MAX ? await findPlace(db, id) : null;
		if (!place) {
			throw new MemberWriteError(400, `${pf.place.label}: not a place on the list`, key);
		}
	}
	if (!Object.hasOwn(u.updates, key)) return undefined;
	const text = u.updates[key].trim();
	const patch: Record<string, string> = {};
	const setCountry = (v: string) => {
		if (pf.country) patch[pf.country.name] = v;
	};
	if (place) {
		u.pickedPlace = { field: key, id: place.id, label: placeLabel(place) };
	} else if (!text) {
		setCountry('');
		return { placeId: null, patch };
	} else {
		const { rows } = await query<{
			place_id: number | null;
			data: Record<string, unknown> | null;
			private_data: Record<string, unknown> | null;
		}>(`SELECT place_id, data, private_data FROM member WHERE group_id = $1 AND id = $2`, [
			group.id,
			memberId
		]);
		const stored = rows[0];
		const values = { ...(stored?.private_data ?? {}), ...(stored?.data ?? {}) };
		const country = !pf.country
			? ''
			: Object.hasOwn(u.updates, pf.country.name)
				? u.updates[pf.country.name]
				: String(ownValue(values, pf.country.name) ?? '');
		place = await resolvePlaceText(db, text, {
			country,
			currentPlaceId: stored?.place_id ?? null
		});
	}
	if (!place) {
		u.unmatchedPlace = key;
		return { placeId: null, patch };
	}
	patch[key] = place.name;
	setCountry(place.countryName);
	return { placeId: place.id, patch };
}

// A row with neither a site nor a value is a blank row the member left, and
// is dropped; one with a value and no site reaches the check and is refused.
export function linkRows(sites: readonly string[], handles: readonly string[]): LinkEntry[] {
	const out: LinkEntry[] = [];
	for (let i = 0; i < Math.max(sites.length, handles.length); i++) {
		const site = sites[i] ?? '';
		const handle = handles[i] ?? '';
		if (handle) out.push({ site, handle });
	}
	return out;
}

// What a refused save hands back to refill the form: the fields the form
// renders, as a plain object. The posted record can hold any name, and the
// serializer SvelteKit returns action data through rejects a `__proto__` key
// with a 500, which would replace the 400 the write path decided.
export function formEcho(u: ProfileUpdate): Record<string, string> {
	const echo: Record<string, string> = {};
	for (const f of editableFields()) {
		if (Object.hasOwn(u.updates, f.key)) echo[f.key] = u.updates[f.key];
	}
	return echo;
}

// The rows a refused save posted, per links field the skin declares.
export function linksEcho(u: ProfileUpdate): Record<string, LinkEntry[]> {
	const echo: Record<string, LinkEntry[]> = {};
	for (const f of editableFields()) {
		if (f.type === 'links' && u.links && Object.hasOwn(u.links, f.key))
			echo[f.key] = u.links[f.key];
	}
	return echo;
}

// The same for the controls that are not text fields, so a refused save does
// not put a privacy choice back to what is stored. Boxes are read off the
// skin's own list, never off the posted names.
export function choiceEcho(u: ProfileUpdate): AffiliationState {
	const checks: Record<string, boolean> = {};
	for (const a of AFFILIATIONS) checks[a.key] = Object.hasOwn(u.checks, a.key);
	return { checks, other: u.other, publicProfile: u.publicProfile };
}

// Save a profile. Returns the number of fields actually changed. Throws
// MemberWriteError (400 unknown or uneditable field or a refused username, 403
// a private field without authority, 404 a member gone since the form
// rendered, 409 a username another member holds or one another save changed
// since this one read it, 429 a username changed too often). A username, when
// the form posted one, commits or rolls back with the rest, so a save refused
// for a taken name changes nothing. A posted name that differs from the stored
// one spends a rename before the save starts, whether or not the save commits.
// A place id naming no place is refused before that, so it spends nothing.
export async function saveMemberProfile(
	group: Group,
	member: Pick<Member, 'id'>,
	u: ProfileUpdate,
	actor: Actor,
	authority: Authority,
	username?: string
): Promise<number> {
	const settled = await settlePlace(group, member.id, u);
	let next: string | null = null;
	if (username?.trim()) {
		const v = checkUsername(username);
		if (!v.ok) throw new MemberWriteError(400, `Username: ${v.message}`, USERNAME_CONTROL);
		next = v.name;
	}
	const spent =
		username === undefined ? 'unchanged' : await spendUsernameChange(group.id, member.id, next);
	if (spent === 'limited') {
		throw new MemberWriteError(
			429,
			'Username: changed too often; try again tomorrow',
			USERNAME_CONTROL
		);
	}
	return updateMember(
		group,
		member.id,
		Object.assign(profilePatch(u), settled?.patch),
		actor,
		authority,
		{
			placeId: settled?.placeId,
			also:
				username === undefined
					? undefined
					: async (client) => {
							const changed = await setUsernameIn(client, {
								group,
								memberId: member.id,
								next,
								field: USERNAME_CONTROL,
								actor
							});
							if (changed && spent === 'unchanged') {
								throw new MemberWriteError(
									409,
									'Username: changed by another save meanwhile; try again',
									USERNAME_CONTROL
								);
							}
						}
		}
	);
}
