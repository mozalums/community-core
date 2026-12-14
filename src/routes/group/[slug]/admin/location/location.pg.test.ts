import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { compile } from 'svelte/compiler';
import { NEARBY_FIELDS } from '$lib/nearby';

// F8: the location settings actions against a real Postgres: the save and its
// audit row, the refusals, the preview that saves nothing and the lines it
// computes over the vendored gazetteer the migration loaded, and the page each
// answer renders.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			try {
				await client.query('BEGIN');
				const out = await fn(client);
				await client.query('COMMIT');
				return out;
			} catch (e) {
				await client.query('ROLLBACK');
				throw e;
			} finally {
				client.release();
			}
		}
	}
});
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});
mock.module('$lib/server/admin', { namedExports: { isAdmin: () => false } });
const core = await import('../../../../../lib/server/audit-core');
let auditFails = false;
mock.module('$lib/server/audit', {
	namedExports: {
		actorOf: core.actorOf,
		auditIn: async (...args: Parameters<typeof core.auditIn>) => {
			if (auditFails) throw new Error('audit insert failed');
			return core.auditIn(...args);
		}
	}
});

registerHooks({
	load(url, context, nextLoad) {
		if (!url.endsWith('.svelte')) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		const { js } = compile(readFileSync(filename, 'utf8'), { filename, generate: 'server' });
		return { format: 'module', source: js.code, shortCircuit: true };
	}
});
const { render } = await import('svelte/server');
const { default: Page } = await import(
	pathToFileURL(resolve('src/routes/group/[slug]/admin/location/+page.svelte')).href
);

const { migrate } = await import('../../../../../lib/server/migrations');
const { actions, load } = await import('./+page.server');
const landing = await import('../landing/+page.server');

const tag = randomBytes(4).toString('hex');
const SLUG = `f08-location-${tag}`;
const OTHER_SLUG = `f08-location-other-${tag}`;
const ADMIN = { email: `admin-${tag}@example.org`, subject: `email:admin-${tag}@example.org` };
const OTHER_ADMIN = {
	email: `other-${tag}@example.org`,
	subject: `email:other-${tag}@example.org`
};
const MEMBER = { email: `m-${tag}@example.org`, subject: `email:m-${tag}@example.org` };
const SF = 5391959;

let groupId = '';
let otherGroupId = '';

before(async () => {
	if (!pool) return;
	await migrate(pool);
	const g = await pool.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, 'F8'), ($2, 'F8 other') RETURNING id`,
		[SLUG, OTHER_SLUG]
	);
	groupId = g.rows[0].id;
	otherGroupId = g.rows[1].id;
	await pool.query(
		`INSERT INTO group_admin (group_id, ident_subject, email) VALUES ($1, $2, $3), ($4, $5, $6)`,
		[groupId, ADMIN.subject, ADMIN.email, otherGroupId, OTHER_ADMIN.subject, OTHER_ADMIN.email]
	);
});

after(async () => {
	if (!pool) return;
	await pool.query(`DELETE FROM audit_event WHERE group_id = ANY($1::uuid[])`, [
		[groupId, otherGroupId].filter(Boolean)
	]);
	await pool.query(`DELETE FROM "group" WHERE slug = ANY($1)`, [[SLUG, OTHER_SLUG]]);
	await pool.end();
});

const DEFAULTS = {
	nearby_enabled: true,
	nearby_scaled: false,
	nearby_km: 50,
	nearby_tier1_pop: 50000,
	nearby_tier1_km: 15,
	nearby_tier2_pop: 500000,
	nearby_tier2_km: 30,
	nearby_tier3_km: 60
};

beforeEach(async () => {
	auditFails = false;
	if (!pool || !groupId) return;
	await pool.query(
		`UPDATE "group" SET nearby_enabled = DEFAULT, nearby_scaled = DEFAULT, nearby_km = DEFAULT,
		        nearby_tier1_pop = DEFAULT, nearby_tier1_km = DEFAULT, nearby_tier2_pop = DEFAULT,
		        nearby_tier2_km = DEFAULT, nearby_tier3_km = DEFAULT
		  WHERE id = $1`,
		[groupId]
	);
	await pool.query(`DELETE FROM audit_event WHERE group_id = $1`, [groupId]);
});

// The form as the page posts it: every field, the checkbox only when on.
const FORM = {
	enabled: 'on',
	mode: 'single',
	km: '50',
	tier1_pop: '50000',
	tier1_km: '15',
	tier2_pop: '500000',
	tier2_km: '30',
	tier3_km: '60'
};

// The form as Save posts it after a preview of the same values: the eight
// fields again under the previewed_ names.
function withPreview(form: Record<string, string>, over: Record<string, string> = {}) {
	const shown: Record<string, string> = {};
	for (const k of ['mode', 'km', 'tier1_pop', 'tier1_km', 'tier2_pop', 'tier2_km', 'tier3_km']) {
		shown[`previewed_${k}`] = form[k];
	}
	shown.previewed_enabled = form.enabled === 'on' ? 'on' : 'off';
	return { ...form, ...shown, ...over };
}

type Ev = Parameters<(typeof actions)['save']>[0];
function event(
	user: { email: string; subject: string } | null,
	form: Record<string, string>,
	action = 'save'
): Ev {
	const body = new FormData();
	for (const [k, v] of Object.entries(form)) body.set(k, v);
	return {
		request: new Request(`https://www.example.org/admin/location?/${action}`, {
			method: 'POST',
			body
		}),
		params: { slug: SLUG },
		locals: { user },
		url: new URL('https://www.example.org/admin/location')
	} as unknown as Ev;
}

async function settings() {
	const { rows } = await pool!.query(
		`SELECT nearby_enabled, nearby_scaled, nearby_km, nearby_tier1_pop, nearby_tier1_km,
		        nearby_tier2_pop, nearby_tier2_km, nearby_tier3_km
		   FROM "group" WHERE id = $1`,
		[groupId]
	);
	return rows[0];
}

async function others() {
	const { rows } = await pool!.query(
		`SELECT landing_md, showcase_enabled, showcase_max, showcase_random FROM "group" WHERE id = $1`,
		[groupId]
	);
	return rows[0];
}

async function audits() {
	const { rows } = await pool!.query<{ category: string; before: unknown; after: unknown }>(
		`SELECT category, before, after FROM audit_event
		  WHERE group_id = $1 AND action = 'location.updated' ORDER BY id`,
		[groupId]
	);
	return rows;
}

test(
	'F8 R1: the migration adds the eight columns with their defaults and constraints',
	opts,
	async () => {
		assert.deepEqual(await settings(), DEFAULTS);
		const client = await pool!.connect();
		try {
			await client.query('BEGIN');
			const refused: [string, RegExp][] = [
				['nearby_km = 0', /group_nearby_km_range/],
				['nearby_tier3_km = 201', /group_nearby_km_range/],
				['nearby_tier1_pop = 0', /group_nearby_pop_order/],
				['nearby_tier2_pop = 50000', /group_nearby_pop_order/],
				['nearby_tier1_km = 31', /group_nearby_km_order/],
				['nearby_tier3_km = 29', /group_nearby_km_order/]
			];
			for (const [set, constraint] of refused) {
				await client.query('SAVEPOINT s');
				await assert.rejects(
					client.query(`UPDATE "group" SET ${set} WHERE id = $1`, [groupId]),
					constraint,
					set
				);
				await client.query('ROLLBACK TO SAVEPOINT s');
			}
			const ext = await client.query(
				`SELECT extname FROM pg_extension WHERE extname IN ('cube', 'earthdistance') ORDER BY 1`
			);
			assert.deepEqual(
				ext.rows.map((r) => r.extname),
				['cube', 'earthdistance']
			);
			const idx = await client.query(
				`SELECT indexdef FROM pg_indexes WHERE indexname = 'geo_place_earth_idx'`
			);
			assert.match(idx.rows[0]?.indexdef ?? '', /USING gist \(ll_to_earth\(lat, lon\)\)/);
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	}
);

test('F8 R3: the load returns the saved values', opts, async () => {
	const data = (await load(event(ADMIN, {}) as never)) as { values: unknown };
	assert.deepEqual(data.values, {
		enabled: true,
		scaled: false,
		km: '50',
		tier1Pop: '50000',
		tier1Km: '15',
		tier2Pop: '500000',
		tier2Km: '30',
		tier3Km: '60'
	});
});

test(
	'F8 R3: a save writes the eight columns and one audit row with all eight before and after',
	opts,
	async () => {
		const before = await others();
		const next = {
			...FORM,
			enabled: '',
			mode: 'scaled',
			km: '25',
			tier2_pop: '900000',
			tier3_km: '90'
		};
		const res = (await actions.save(event(ADMIN, withPreview(next)))) as {
			saved: boolean;
			values: unknown;
		};
		assert.equal(res.saved, true);
		const after = {
			nearby_enabled: false,
			nearby_scaled: true,
			nearby_km: 25,
			nearby_tier1_pop: 50000,
			nearby_tier1_km: 15,
			nearby_tier2_pop: 900000,
			nearby_tier2_km: 30,
			nearby_tier3_km: 90
		};
		assert.deepEqual(await settings(), after);
		assert.deepEqual(await others(), before, 'the save wrote a column outside the eight');
		const rows = await audits();
		assert.equal(rows.length, 1);
		assert.equal(rows[0].category, 'content');
		assert.deepEqual(rows[0].before, DEFAULTS);
		assert.deepEqual(rows[0].after, after);

		await actions.save(event(ADMIN, withPreview(next)));
		assert.equal((await audits()).length, 1, 'an unchanged save wrote an audit row');
	}
);

test('F8 R3: an unchanged save writes no audit row', opts, async () => {
	const res = (await actions.save(event(ADMIN, withPreview(FORM)))) as { saved: boolean };
	assert.equal(res.saved, true);
	assert.equal((await audits()).length, 0);
});

test(
	'F8 R3: each constraint is refused with 400, naming the field and rule, echoing the values',
	opts,
	async () => {
		const cases: [Record<string, string>, string, RegExp][] = [
			[{ km: '0' }, 'km', /Radius for every city .* 1 to 200 km/],
			[{ km: '201' }, 'km', /1 to 200 km/],
			[{ tier1_km: '0' }, 'tier1_km', /1 to 200 km/],
			[{ tier2_km: '201' }, 'tier2_km', /1 to 200 km/],
			[{ tier3_km: 'x' }, 'tier3_km', /whole number/],
			[{ tier1_pop: '0' }, 'tier1_pop', /First population threshold/],
			[{ tier2_pop: '50000' }, 'tier2_pop', /larger than the first/],
			[{ tier1_km: '31' }, 'tier2_km', /at least the radius under the first/],
			[{ tier3_km: '29' }, 'tier3_km', /at least the radius under the second/]
		];
		for (const [over, field, message] of cases) {
			const res = (await actions.save(
				event(ADMIN, withPreview({ ...FORM, mode: 'scaled', ...over }))
			)) as {
				status: number;
				data: { error: string; field: string; values: Record<string, unknown> };
			};
			assert.equal(res.status, 400, JSON.stringify(over));
			assert.equal(res.data.field, field);
			assert.match(res.data.error, message);
			assert.equal(res.data.values.scaled, true);
			const [k, v] = Object.entries(over)[0];
			const key = Object.entries(NEARBY_FIELDS).find(([, f]) => f.name === k)![0];
			assert.equal(res.data.values[key], v, `${k} not echoed`);
		}
		assert.deepEqual(await settings(), DEFAULTS);
		assert.equal((await audits()).length, 0);
	}
);

async function refusal(fn: () => unknown) {
	try {
		await fn();
	} catch (e) {
		return { status: (e as { status: number }).status, body: (e as { body: unknown }).body };
	}
	assert.fail('the action did not refuse');
}

test(
	'F8 R3: another group’s admin and a plain member get the refusal the Landing page save gives',
	opts,
	async () => {
		for (const user of [OTHER_ADMIN, MEMBER]) {
			const save = await refusal(() =>
				actions.save(event(user, withPreview({ ...FORM, km: '9' })))
			);
			const preview = await refusal(() => actions.preview(event(user, FORM, 'preview')));
			const markdown = await refusal(() =>
				landing.actions.markdown(event(user, { md: '# x' }) as never)
			);
			assert.deepEqual(save, markdown);
			assert.deepEqual(preview, markdown);
			assert.equal(save.status, 403);
		}
		assert.deepEqual(await settings(), DEFAULTS);
		assert.equal((await audits()).length, 0);
	}
);

test('F8 invariant: an audit failure rolls the settings save back', opts, async () => {
	auditFails = true;
	const res = (await actions.save(event(ADMIN, withPreview({ ...FORM, km: '9' })))) as {
		status: number;
	};
	assert.equal(res.status, 500);
	assert.deepEqual(await settings(), DEFAULTS);
});

test(
	'F8 invariant: the Landing page saves leave the nearby columns as they were',
	opts,
	async () => {
		await pool!.query(`UPDATE "group" SET nearby_scaled = true, nearby_km = 7 WHERE id = $1`, [
			groupId
		]);
		const before = await settings();
		await landing.actions.markdown(event(ADMIN, { md: '# hello' }) as never);
		await landing.actions.showcase(event(ADMIN, { max: '3' }) as never);
		assert.deepEqual(await settings(), before);
	}
);

type Answer = Record<string, unknown> & { lines?: string[]; previewed?: unknown };
type Failure = { status: number; data: Answer };

const flat = (t: string) => t.replace(/\s+/g, ' ');
// The page an action's answer renders: its one button, its form action, its
// hidden fields and its preview lines.
function page(answer: Answer) {
	const body = render(Page, {
		props: { data: { group: { slug: SLUG }, values: answer.values }, form: answer } as never
	}).body.replace(/<!--[^>]*-->/g, '');
	const buttons = body.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
	assert.equal(buttons.length, 1);
	return {
		body,
		button: flat(buttons[0].replace(/<[^>]*>/g, '')).trim(),
		action: body.match(/<form[^>]*action="([^"]*)"/)?.[1],
		hidden: Object.fromEntries(
			[...body.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map((m) => [
				m[0].match(/name="([^"]*)"/)![1],
				m[0].match(/value="([^"]*)"/)?.[1] ?? ''
			])
		),
		lines: [
			...body
				.split('data-preview-lines')[1]
				.split('</ul>')[0]
				.matchAll(/<li>([\s\S]*?)<\/li>/g)
		].map((m) => flat(m[1]).trim())
	};
}

const PREVIEWED = withPreview(FORM);
const hiddenOf = (form: Record<string, string>) =>
	Object.fromEntries(Object.entries(withPreview(form)).filter(([k]) => k.startsWith('previewed_')));
const SF_LINE = 'San Francisco, California, United States: 827,526 people';

async function nothingSaved() {
	assert.deepEqual(await settings(), DEFAULTS, 'a preview saved');
	assert.equal((await audits()).length, 0, 'a preview audited');
}

test(
	'F8 R4: ?/preview for San Francisco in each mode renders its line, the hidden values and Save, saving nothing',
	opts,
	async () => {
		const cases: [Record<string, string>, string][] = [
			[{ ...FORM, city: 'San Francisco' }, `${SF_LINE}, 50 km`],
			[{ ...FORM, mode: 'scaled', city: 'San Francisco' }, `${SF_LINE}, 60 km`],
			[
				{ ...FORM, mode: 'scaled', tier2_pop: '900000', city: 'San Francisco' },
				`${SF_LINE}, 30 km`
			],
			[{ ...FORM, enabled: '', city: 'San Francisco' }, `${SF_LINE}, only members in this city`]
		];
		for (const [form, line] of cases) {
			const answer = (await actions.preview(event(ADMIN, form, 'preview'))) as Answer;
			const shown = page(answer);
			assert.equal(shown.lines[0], line, JSON.stringify(form));
			assert.ok(shown.lines.length <= 5);
			assert.equal(shown.button, 'Save');
			assert.equal(shown.action, '?/save');
			assert.deepEqual(shown.hidden, hiddenOf(form));
			assert.match(shown.body, /<input[^>]*name="city"[^>]*value="San Francisco"/);
		}
		await nothingSaved();
	}
);

test('F8 R4: ?/preview for Springfield renders several lines, at most 5', opts, async () => {
	const shown = page(
		(await actions.preview(event(ADMIN, { ...FORM, city: 'Springfield' }, 'preview'))) as Answer
	);
	assert.equal(shown.lines.length, 5);
	assert.ok(shown.lines.every((l) => l.startsWith('Springfield, ') && l.endsWith(', 50 km')));
	assert.ok(new Set(shown.lines).size > 1, 'one Springfield described five times');
	assert.equal(shown.button, 'Save');
	assert.deepEqual(shown.hidden, hiddenOf(FORM));
	await nothingSaved();
});

test(
	'F8 R4: ?/preview for an unmatched city says so, an empty city shows no line, both rendering Save',
	opts,
	async () => {
		const missed = page(
			(await actions.preview(
				event(ADMIN, { ...FORM, city: 'Qwzxv Plorbtown' }, 'preview')
			)) as Answer
		);
		assert.deepEqual(missed.lines, ['No place matches “Qwzxv Plorbtown”']);
		assert.equal(missed.button, 'Save');
		assert.deepEqual(missed.hidden, hiddenOf(FORM));

		for (const city of ['', '   ']) {
			const empty = page(
				(await actions.preview(event(ADMIN, { ...FORM, city }, 'preview'))) as Answer
			);
			assert.deepEqual(empty.lines, []);
			assert.equal(empty.button, 'Save');
			assert.deepEqual(empty.hidden, hiddenOf(FORM));
		}
		const absent = page((await actions.preview(event(ADMIN, FORM, 'preview'))) as Answer);
		assert.deepEqual(absent.lines, []);
		await nothingSaved();
	}
);

test(
	'F8 R4: ?/save with the previewed values saves and renders Saved and Preview; the city does not matter',
	opts,
	async () => {
		const next = { ...FORM, mode: 'scaled', tier3_km: '90' };
		const answer = (await actions.save(
			event(ADMIN, { ...withPreview(next), city: 'Springfield' })
		)) as Answer;
		assert.equal(answer.saved, true);
		const shown = page(answer);
		assert.match(flat(shown.body), /Saved\./);
		assert.equal(shown.button, 'Preview');
		assert.equal(shown.action, '?/preview');
		assert.deepEqual(shown.hidden, {});
		assert.deepEqual(shown.lines, []);
		assert.match(shown.body, /<input[^>]*name="tier3_km"[^>]*value="90"/);
		assert.deepEqual(await settings(), { ...DEFAULTS, nearby_scaled: true, nearby_tier3_km: 90 });
		assert.equal((await audits()).length, 1);
	}
);

test(
	'F8 R4: ?/save after a value changed, or with the hidden values missing, saves nothing and previews instead',
	opts,
	async () => {
		const changed = { ...FORM, km: '25', city: 'San Francisco' };
		const posts: [string, Record<string, string>][] = [
			['km changed', { ...PREVIEWED, km: '25', city: 'San Francisco' }],
			['enabled changed', { ...PREVIEWED, enabled: '', km: '25', city: 'San Francisco' }],
			['hidden missing', changed],
			['one hidden missing', (({ previewed_tier3_km: _, ...rest }) => rest)(withPreview(changed))]
		];
		for (const [name, form] of posts) {
			const answer = (await actions.save(event(ADMIN, form))) as Answer;
			const expected = (await actions.preview(event(ADMIN, form, 'preview'))) as Answer;
			assert.deepEqual(answer, expected, name);
			assert.equal(answer.saved, undefined, name);
			const shown = page(answer);
			assert.equal(shown.button, 'Save', name);
			assert.equal(shown.action, '?/save', name);
			assert.deepEqual(shown.hidden, hiddenOf(form), name);
			assert.ok(shown.lines[0].startsWith(SF_LINE), name);
			assert.match(shown.body, /<input[^>]*name="km"[^>]*value="25"/, name);
		}
		await nothingSaved();
	}
);

test('F8 R3: an invalid value on either action fails 400 and renders Preview', opts, async () => {
	const bad = { ...FORM, km: '0', city: 'San Francisco' };
	for (const [name, ev] of [
		['preview', event(ADMIN, bad, 'preview')],
		[
			'save, previewed valid',
			event(ADMIN, { ...withPreview(FORM), km: '0', city: 'San Francisco' })
		],
		['save, previewed equal', event(ADMIN, withPreview(bad))],
		['save, no hidden', event(ADMIN, bad)]
	] as const) {
		const run = name === 'preview' ? actions.preview : actions.save;
		const res = (await run(ev)) as unknown as Failure;
		assert.equal(res.status, 400, name);
		assert.equal(res.data.field, 'km', name);
		const shown = page(res.data);
		assert.equal(shown.button, 'Preview', name);
		assert.equal(shown.action, '?/preview', name);
		assert.deepEqual(shown.hidden, {}, name);
		assert.match(shown.body, /<input[^>]*name="km"[^>]*value="0"[^>]*aria-invalid="true"/, name);
	}
	await nothingSaved();
});

test(
	'F8 R3 invariant: a location save changes no column outside the eight nearby settings',
	opts,
	async () => {
		await pool!.query(`UPDATE "group" SET updated_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [
			groupId
		]);
		const untouched = async () => {
			const { rows } = await pool!.query(
				`SELECT to_jsonb(g) - $2::text[] AS rest FROM "group" g WHERE id = $1`,
				[groupId, Object.keys(DEFAULTS)]
			);
			return rows[0].rest;
		};
		const before = await untouched();
		const result = (await actions.save(event(ADMIN, withPreview({ ...FORM, km: '25' })))) as {
			saved: boolean;
		};
		assert.equal(result.saved, true);
		assert.deepEqual(await untouched(), before);
	}
);
