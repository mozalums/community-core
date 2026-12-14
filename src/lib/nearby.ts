// A group's nearby-search radius settings, the rule that turns them into a
// radius for one place, and the admin form's reading of them. Search and the
// settings page's preview share it, so the preview an admin sees is the radius
// search applies.

export type NearbySettings = {
	nearbyEnabled: boolean;
	nearbyScaled: boolean;
	nearbyKm: number;
	nearbyTier1Pop: number;
	nearbyTier1Km: number;
	nearbyTier2Pop: number;
	nearbyTier2Km: number;
	nearbyTier3Km: number;
};

// The column defaults of migration 30.
export const NEARBY_DEFAULTS: NearbySettings = {
	nearbyEnabled: true,
	nearbyScaled: false,
	nearbyKm: 50,
	nearbyTier1Pop: 50_000,
	nearbyTier1Km: 15,
	nearbyTier2Pop: 500_000,
	nearbyTier2Km: 30,
	nearbyTier3Km: 60
};

export const NEARBY_MAX_KM = 200;
const INT_MAX = 2_147_483_647;

// The one place the tier rule lives. A place's population is 0 when GeoNames
// does not know it, and 0 is below any threshold, so an unknown town gets the
// smallest radius rather than the largest.
export function nearbyRadiusKm(s: NearbySettings, population: number): number {
	if (!s.nearbyScaled) return s.nearbyKm;
	if (population < s.nearbyTier1Pop) return s.nearbyTier1Km;
	if (population < s.nearbyTier2Pop) return s.nearbyTier2Km;
	return s.nearbyTier3Km;
}

// The settings by column name, the form an audit row records them in.
export function nearbyColumns(s: NearbySettings) {
	return {
		nearby_enabled: s.nearbyEnabled,
		nearby_scaled: s.nearbyScaled,
		nearby_km: s.nearbyKm,
		nearby_tier1_pop: s.nearbyTier1Pop,
		nearby_tier1_km: s.nearbyTier1Km,
		nearby_tier2_pop: s.nearbyTier2Pop,
		nearby_tier2_km: s.nearbyTier2Km,
		nearby_tier3_km: s.nearbyTier3Km
	};
}

export type NearbyRow = ReturnType<typeof nearbyColumns>;

export const NEARBY_COLUMNS = Object.keys(nearbyColumns(NEARBY_DEFAULTS)).join(', ');

export function nearbyFromRow(r: NearbyRow): NearbySettings {
	return {
		nearbyEnabled: r.nearby_enabled,
		nearbyScaled: r.nearby_scaled,
		nearbyKm: r.nearby_km,
		nearbyTier1Pop: r.nearby_tier1_pop,
		nearbyTier1Km: r.nearby_tier1_km,
		nearbyTier2Pop: r.nearby_tier2_pop,
		nearbyTier2Km: r.nearby_tier2_km,
		nearbyTier3Km: r.nearby_tier3_km
	};
}

// The form as posted: numbers stay text, so a refused value is echoed as typed.
export type NearbyFormValues = {
	enabled: boolean;
	scaled: boolean;
	km: string;
	tier1Pop: string;
	tier1Km: string;
	tier2Pop: string;
	tier2Km: string;
	tier3Km: string;
};

export type NearbyNumberField = Exclude<keyof NearbyFormValues, 'enabled' | 'scaled'>;

// Each number input's form name, and what an error message calls it.
export const NEARBY_FIELDS: Record<NearbyNumberField, { name: string; label: string }> = {
	km: { name: 'km', label: 'Radius for every city' },
	tier1Pop: { name: 'tier1_pop', label: 'First population threshold' },
	tier1Km: { name: 'tier1_km', label: 'Radius under the first threshold' },
	tier2Pop: { name: 'tier2_pop', label: 'Second population threshold' },
	tier2Km: { name: 'tier2_km', label: 'Radius under the second threshold' },
	tier3Km: { name: 'tier3_km', label: 'Radius for larger cities' }
};

export function nearbyFormValues(s: NearbySettings): NearbyFormValues {
	return {
		enabled: s.nearbyEnabled,
		scaled: s.nearbyScaled,
		km: String(s.nearbyKm),
		tier1Pop: String(s.nearbyTier1Pop),
		tier1Km: String(s.nearbyTier1Km),
		tier2Pop: String(s.nearbyTier2Pop),
		tier2Km: String(s.nearbyTier2Km),
		tier3Km: String(s.nearbyTier3Km)
	};
}

export function readNearbyForm(form: { get(name: string): unknown }): NearbyFormValues {
	const text = (name: string) => String(form.get(name) ?? '').trim();
	const out = {
		enabled: form.get('enabled') === 'on',
		scaled: form.get('mode') === 'scaled'
	} as NearbyFormValues;
	for (const [k, f] of Object.entries(NEARBY_FIELDS)) out[k as NearbyNumberField] = text(f.name);
	return out;
}

// The hidden fields a preview emits hold the eight values it showed under
// these names, so Save can tell whether the form still holds them.
export const PREVIEWED_PREFIX = 'previewed_';
const FORM_NAMES = ['enabled', 'mode', ...Object.values(NEARBY_FIELDS).map((f) => f.name)];

export function previewedFields(v: NearbyFormValues): [string, string][] {
	return [
		['enabled', v.enabled ? 'on' : 'off'],
		['mode', v.scaled ? 'scaled' : 'single'],
		...(Object.entries(NEARBY_FIELDS) as [NearbyNumberField, { name: string }][]).map(
			([k, f]): [string, string] => [f.name, v[k]]
		)
	].map(([n, value]) => [PREVIEWED_PREFIX + n, value]);
}

// The previewed values, or null when any of the eight hidden fields is absent.
export function readPreviewedForm(form: { get(name: string): unknown }): NearbyFormValues | null {
	const get = (name: string) => form.get(PREVIEWED_PREFIX + name);
	if (FORM_NAMES.some((n) => get(n) === null || get(n) === undefined)) return null;
	return readNearbyForm({ get });
}

export type NearbyProblem = { field: string; message: string };

// The settings the values name, or the first rule they break, by the field
// and the rule. These are migration 30's constraints, checked here so a
// refusal can say which field is wrong rather than surfacing a constraint name.
export function parseNearby(
	v: NearbyFormValues
):
	| { settings: NearbySettings; problem?: undefined }
	| { settings?: undefined; problem: NearbyProblem } {
	const n: Partial<Record<NearbyNumberField, number>> = {};
	for (const [k, f] of Object.entries(NEARBY_FIELDS) as [
		NearbyNumberField,
		{ name: string; label: string }
	][]) {
		const raw = v[k];
		const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
		const isPop = k === 'tier1Pop' || k === 'tier2Pop';
		const [lo, hi] = isPop ? [1, INT_MAX] : [1, NEARBY_MAX_KM];
		if (!Number.isSafeInteger(num) || num < lo || num > hi) {
			return {
				problem: {
					field: f.name,
					message: isPop
						? `${f.label} must be a whole number from 1 to ${INT_MAX.toLocaleString('en-US')}.`
						: `${f.label} must be a whole number from 1 to ${NEARBY_MAX_KM} km.`
				}
			};
		}
		n[k] = num;
	}
	const s: NearbySettings = {
		nearbyEnabled: v.enabled,
		nearbyScaled: v.scaled,
		nearbyKm: n.km!,
		nearbyTier1Pop: n.tier1Pop!,
		nearbyTier1Km: n.tier1Km!,
		nearbyTier2Pop: n.tier2Pop!,
		nearbyTier2Km: n.tier2Km!,
		nearbyTier3Km: n.tier3Km!
	};
	if (s.nearbyTier2Pop <= s.nearbyTier1Pop) {
		return {
			problem: {
				field: NEARBY_FIELDS.tier2Pop.name,
				message: `${NEARBY_FIELDS.tier2Pop.label} must be larger than the first.`
			}
		};
	}
	if (s.nearbyTier2Km < s.nearbyTier1Km) {
		return {
			problem: {
				field: NEARBY_FIELDS.tier2Km.name,
				message: `${NEARBY_FIELDS.tier2Km.label} must be at least the radius under the first threshold.`
			}
		};
	}
	if (s.nearbyTier3Km < s.nearbyTier2Km) {
		return {
			problem: {
				field: NEARBY_FIELDS.tier3Km.name,
				message: `${NEARBY_FIELDS.tier3Km.label} must be at least the radius under the second threshold.`
			}
		};
	}
	return { settings: s };
}

export type PreviewPlace = { label: string; population: number };

export function nearbyPreviewLine(place: PreviewPlace, s: NearbySettings): string {
	const people = `${place.population.toLocaleString('en-US')} people`;
	const reach = s.nearbyEnabled
		? `${nearbyRadiusKm(s, place.population)} km`
		: 'only members in this city';
	return `${place.label}: ${people}, ${reach}`;
}
