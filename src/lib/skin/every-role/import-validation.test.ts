import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, mock, test } from 'node:test';
import { EVERY_ROLE_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(EVERY_ROLE_FIELDS) });

// The roster import against fields the default skin has none of: a url, a
// checkbox, the avatar-role photo and a retired field. Every value an import
// would write passes the check a profile save applies, and a row that fails is
// left out with the rest of the file still applied.

const { applyImportPlan, previewImport, runImport } = await import('../../server/member-import');
const { previewView } = await import('../../server/import-core');
const { memberCsv } = await import('../../server/member-export');
type Db = import('../../server/member-import').Db;

type Row = {
	id: string;
	email: string;
	status: string;
	data: Record<string, unknown>;
	private_data: Record<string, unknown>;
	name: string | null;
	city: string | null;
};
type Plan = { id: string; group_id: string; created_by: string; mode: string; keys: string; rows: string; digest: string };

const GROUP = { id: 'g-1', slug: 'example' };
const ACTOR = { actorSubject: 'email:admin@example.com', actorEmail: 'admin@example.com' };
const PCT = 10;

let members: Row[] = [];
let plans: Plan[] = [];
let ids = 0;

function row(email: string, r: Partial<Row> = {}): Row {
	return {
		id: `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
		email,
		status: 'active',
		data: {},
		private_data: {},
		name: null,
		city: null,
		...r
	};
}

const client: Db = {
	async query(text: string, values: unknown[] = []) {
		const t = text.replace(/\s+/g, ' ').trim();
		const out = (rows: unknown[]) => ({ rows: rows as never[], rowCount: rows.length });
		if (t.startsWith('SELECT pg_advisory')) return out([]);
		if (t.startsWith('SELECT id, email::text AS email, status, data::text')) {
			return out(
				[...members]
					.sort((a, b) => a.email.toLowerCase().localeCompare(b.email.toLowerCase()))
					.map((m) => ({
						...m,
						data: JSON.stringify(m.data),
						private_data: JSON.stringify(m.private_data)
					}))
			);
		}
		if (t.startsWith('DELETE FROM member_import_plan')) {
			if (t.includes('WHERE id')) plans = plans.filter((p) => p.id !== values[0]);
			return out([]);
		}
		if (t.startsWith('INSERT INTO member_import_plan')) {
			const [group_id, created_by, mode, keys, rows, digest] = values as string[];
			const id = `00000000-0000-4000-9000-${String(++ids).padStart(12, '0')}`;
			plans.push({ id, group_id, created_by, mode, keys, rows, digest });
			return out([{ id }]);
		}
		if (t.startsWith('SELECT mode, keys::text')) {
			const [id, g, by] = values;
			return out(
				plans
					.filter((p) => p.id === id && p.group_id === g && p.created_by === by)
					.map((p) => ({ ...p, rows: JSON.parse(p.rows) }))
			);
		}
		if (t.startsWith('INSERT INTO member (')) {
			const [, email, name, city, data, priv] = values as string[];
			const r = row(email, { name, city, data: JSON.parse(data), private_data: JSON.parse(priv) });
			members.push(r);
			return out([{ id: r.id }]);
		}
		if (t.startsWith("UPDATE member SET status = 'removed'")) {
			const keep = new Set((values[1] as string[]).map((e) => e.toLowerCase()));
			const marked = new Set((values[2] as string[]).map((e) => e.toLowerCase()));
			const hit = members.filter(
				(m) =>
					m.status === 'active' &&
					(!keep.has(m.email.toLowerCase()) || marked.has(m.email.toLowerCase()))
			);
			for (const m of hit) m.status = 'removed';
			return out(hit.map((m) => ({ id: m.id, email: m.email })));
		}
		if (t.startsWith('UPDATE member SET data')) {
			const [, id, data, priv, name, city, status] = values as string[];
			const m = members.find((x) => x.id === id)!;
			Object.assign(m, { data: JSON.parse(data), private_data: JSON.parse(priv), name, city });
			if (status) m.status = status;
			return out([]);
		}
		if (t.startsWith('INSERT INTO audit_event')) return out([]);
		throw new Error(`the fake does not know: ${t.slice(0, 80)}`);
	}
};

beforeEach(() => {
	members = [];
	plans = [];
});

const csv = (rows: string[][]) => rows.map((r) => r.join(',')).join('\r\n') + '\r\n';

async function previewThenApply(text: string, mode: 'merge' | 'replace') {
	const p = await previewImport(client, GROUP, ACTOR, { text, mode, confirmPercent: PCT });
	assert.ok(p.ok, JSON.stringify(p));
	assert.ok(p.planId, 'no plan was stored');
	const applied = await applyImportPlan(
		client,
		GROUP,
		ACTOR,
		{ planId: p.planId, digest: p.digest, typed: null, confirmPercent: PCT },
		{ recordPrivateValues: false }
	);
	assert.ok(applied.ok, JSON.stringify(applied));
	return { preview: p, view: previewView(p.diff), applied };
}

const stored = (email: string) => {
	const m = members.find((x) => x.email === email);
	return m && { ...m.private_data, ...m.data };
};

test('B41: a javascript: url is refused as a row error and never stored', async () => {
	const { view, applied } = await previewThenApply(
		csv([
			['Email', 'Website'],
			['js@example.org', 'javascript:alert(1)'],
			['ok@example.org', 'https://ok.example']
		]),
		'merge'
	);
	assert.ok(
		!members.some((m) => String(m.data.website ?? '').startsWith('javascript:')),
		'a javascript: url was stored'
	);
	assert.equal(stored('js@example.org'), undefined);
	assert.deepEqual(view.refused, [
		{ email: 'js@example.org', at: 'row 2', field: 'Website', reason: 'must start with https://' }
	]);
	assert.equal(stored('ok@example.org')?.website, 'https://ok.example');
	assert.equal(applied.ok && applied.added, 1);
});

test('B41: each value a profile save refuses is a row error naming row and column; the valid row imports', async () => {
	members = [row('ada@example.com', { data: { website: 'https://ada.example' } })];
	const { view, applied } = await previewThenApply(
		csv([
			['Email', 'Website', 'Public profile', 'Bio', 'Photo', 'Legacy access'],
			['box@example.org', '', 'maybe', '', '', ''],
			['obj@example.org', '', '', '"json:{""a"":1}"', '', ''],
			['pic@example.org', '', '', '', 'https://evil.example/p.png', ''],
			['old@example.org', '', '', '', '', 'granted'],
			['ada@example.com', 'javascript:alert(1)', '', '', '', ''],
			['ok@example.org', 'https://ok.example', 'TRUE', 'hello', '', '']
		]),
		'merge'
	);
	assert.deepEqual(
		view.refused.map((r) => [r.at, r.email, r.field]),
		[
			['row 2', 'box@example.org', 'Public profile'],
			['row 3', 'obj@example.org', 'Bio'],
			['row 4', 'pic@example.org', 'Photo'],
			['row 5', 'old@example.org', 'Legacy access'],
			['row 6', 'ada@example.com', 'Website']
		]
	);
	for (const r of view.refused) assert.ok(r.reason.length > 0, `${r.at} has no reason`);
	assert.match(view.refused[0].reason, /TRUE or FALSE/);
	assert.match(view.refused[1].reason, /text/);
	assert.match(view.refused[2].reason, /photo upload/);

	assert.deepEqual(
		members.map((m) => m.email).sort(),
		['ada@example.com', 'ok@example.org'],
		'only the valid row was added'
	);
	assert.equal(stored('ada@example.com')?.website, 'https://ada.example');
	assert.deepEqual(stored('ok@example.org'), {
		website: 'https://ok.example',
		publicProfile: 'TRUE',
		bio: 'hello'
	});
	assert.equal(applied.ok && applied.added, 1);
	assert.equal(applied.ok && applied.changed, 0);
});

test('B41: a refused row in replace mode is left alone, neither removed nor changed', async () => {
	members = [
		row('ada@example.com', { data: { website: 'https://ada.example' } }),
		row('bob@example.com'),
		row('cy@example.com'),
		row('di@example.com')
	];
	const { view } = await previewThenApply(
		csv([
			['Email', 'Status', 'Website'],
			['ada@example.com', 'removed', 'javascript:alert(1)'],
			['bob@example.com', 'active', ''],
			['cy@example.com', 'active', ''],
			['di@example.com', 'active', 'https://di.example']
		]),
		'replace'
	);
	assert.deepEqual(
		view.refused.map((r) => r.email),
		['ada@example.com']
	);
	assert.equal(members.find((m) => m.email === 'ada@example.com')?.status, 'active');
	assert.equal(stored('ada@example.com')?.website, 'https://ada.example');
	assert.equal(stored('di@example.com')?.website, 'https://di.example');
});

test('B41: an unmodified export refuses the rows holding values a save would refuse, and changes nothing', async () => {
	members = [
		row('ada@example.com', {
			data: { website: 'javascript:legacy()', publicProfile: 'maybe' },
			private_data: { photo: '/avatars/ada.png', legacyAccess: 'granted', 'x.Tags': ['a', 'b'] }
		})
	];
	const before = structuredClone(members);
	const text = memberCsv(
		members.map((m) => ({ email: m.email, status: m.status, data: m.data, privateData: m.private_data })),
		{ includePrivate: true, includeRemoved: true }
	);
	const p = await previewImport(client, GROUP, ACTOR, { text, mode: 'replace', confirmPercent: PCT });
	assert.ok(p.ok, JSON.stringify(p));
	// The photo and the retired field are carried unchanged. The x.* column is
	// import-writable, so its stored list is refused like the two save fields.
	assert.deepEqual(
		previewView(p.diff).refused.map((r) => r.field),
		['Website', 'Public profile', 'Tags']
	);
	assert.deepEqual(p.diff.removed, []);
	assert.equal(p.diff.unchanged, 0);
	assert.match(p.warnings.join('\n'), /"Photo"/);
	assert.match(p.warnings.join('\n'), /"Legacy access"/);
	assert.deepEqual(members, before);
});

test('B41: the operator script leaves a refused row out and applies the rest', async () => {
	const out = await runImport(client, GROUP, ACTOR, {
		text: csv([
			['Email', 'Website'],
			['js@example.org', 'javascript:alert(1)'],
			['ok@example.org', 'https://ok.example']
		]),
		mode: 'merge',
		apply: true,
		confirmRemovals: null,
		recordPrivateValues: false
	});
	assert.ok(out.ok, JSON.stringify(out));
	assert.deepEqual(
		out.diff.refused.map((r) => r.row.email),
		['js@example.org']
	);
	assert.deepEqual(
		members.map((m) => m.email),
		['ok@example.org']
	);
});

test('B41 review R1: an unchanged invalid URL refuses the whole submitted row', async () => {
    members = [row('ada@example.com', { data: { website: 'javascript:legacy()', bio: 'before' } })];
    const { view } = await previewThenApply(csv([
        ['Email', 'Website', 'Bio'],
        ['ada@example.com', 'javascript:legacy()', 'after'],
        ['ok@example.org', 'https://ok.example', 'valid']
    ]), 'merge');
    assert.deepEqual(view.refused.map(r => [r.at, r.email, r.field]),
        [['row 2', 'ada@example.com', 'Website']], JSON.stringify({ refused: view.refused, ada: stored('ada@example.com') }));
    assert.equal(stored('ada@example.com')?.bio, 'before');
    assert.equal(stored('ok@example.org')?.bio, 'valid');
});

test('B41 review R2: an invalid links row does not prevent the valid row importing', async () => {
    const { view } = await previewThenApply(csv([
        ['Email', 'Profiles'],
        ['bad@example.org', 'website:javascript:alert(1)'],
        ['ok@example.org', 'website:https://ok.example']
    ]), 'merge');
    assert.deepEqual(view.refused.map(r => [r.at, r.email, r.field]),
        [['row 2', 'bad@example.org', 'Profiles']]);
    assert.ok(view.refused[0].reason.length);
    assert.equal(stored('bad@example.org'), undefined);
    assert.deepEqual(stored('ok@example.org')?.profiles,
        [{ site: 'website', handle: 'https://ok.example/' }]);
});

test('B41 review R3: a forbidden heading is reported even when every cell is blank', async () => {
    const p = await previewImport(client, GROUP, ACTOR, {
        text: csv([['Email', 'Photo', 'Legacy access'], ['ok@example.org', '', '']]),
        mode: 'merge', confirmPercent: PCT
    });
    const diagnostics = p.ok
        ? [...p.warnings, ...previewView(p.diff).refused.map(r => `${r.field}: ${r.reason}`)]
        : [...p.errors, ...p.warnings];
    assert.match(diagnostics.join('\n'), /Photo/, JSON.stringify(p));
    assert.match(diagnostics.join('\n'), /Legacy access/, JSON.stringify(p));
});

test('B41: docs/features.md says imported values pass the same checks as an edit', () => {
	const doc = readFileSync('docs/features.md', 'utf8');
	const start = doc.indexOf('## Roster import');
	const section = doc.slice(start, doc.indexOf('\n## ', start + 1));
	assert.match(
		section,
		/\*\*Values pass the same checks as an edit\.\*\* Every value an import submits goes through `validatePatch`/
	);
	assert.match(section, /A row that fails is not imported/);
});

test('B41 review R1: an unchanged invalid x column refuses its submitted row', async () => {
    const { validatePatch } = await import('$lib/server/member-write-core');
    assert.throws(() => validatePatch({ 'x.Tags': true }, {
        writer: 'system', mayWritePrivate: true
    }), /wrong type/);
    members = [row('ada@example.com', {
        data: { bio: 'before' }, private_data: { 'x.Tags': true }
    })];
    const { view } = await previewThenApply(csv([
        ['Email', 'x.Tags', 'Bio'],
        ['ada@example.com', 'json:true', 'after'],
        ['ok@example.org', 'ordinary text', 'valid']
    ]), 'merge');
    assert.deepEqual(view.refused.map(r => [r.at, r.email, r.field]),
        [['row 2', 'ada@example.com', 'Tags']],
        JSON.stringify({ refused: view.refused, ada: stored('ada@example.com') }));
    assert.equal(stored('ada@example.com')?.bio, 'before');
    assert.equal(stored('ok@example.org')?.bio, 'valid');
});

test('B41 review: the run report names a branch-held test for each requirement', {
    skip: !process.env.B41_RUN_REPORT
}, () => {
    const report = readFileSync(process.env.B41_RUN_REPORT!, 'utf8');
    const suite = readFileSync('src/lib/skin/every-role/import-validation.test.ts', 'utf8');
    const names = [...suite.matchAll(/^test\('([^']+)'/gm)].map(match => match[1]);
    const lines = report.split(/\r?\n/);
    const missing = [1, 2, 3, 4, 5].filter(n => {
        const heading = new RegExp(`^\\s*[-*]\\s+(?:${n},\\s*)?R${n}:`);
        return !lines.some(line => heading.test(line) &&
            names.some(name => line.includes('`' + name + '`')));
    });
    assert.deepEqual(missing, [], 'Missing explicit requirement-to-test lines: ' +
        missing.map(n => `R${n}`).join(', '));
});
