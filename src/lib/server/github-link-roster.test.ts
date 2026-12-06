import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCsv } from './csv-core';
import { diffImport, parseImport, type RosterMember } from './import-core';
import { DEFAULT_FIELD_SCHEMA, type FieldDef } from './field-schema';
import {
	columnHeading,
	columnKey,
	GITHUB_KEY,
	GITHUB_LABEL,
	memberCsv,
	readMemberCsv,
	type ExportMember
} from './member-export';

// The linked GitHub login in the roster files: the export carries it, and the
// import reads the column as one it never writes, because a link is proven by
// its member through GitHub and a spreadsheet proves nothing.

const member = (email: string, githubLogin: string | null = null): RosterMember & ExportMember => ({
	id: `id-${email}`,
	email,
	status: 'active',
	data: { name: email.split('@')[0] },
	privateData: {},
	githubLogin
});
const opts = { includePrivate: false, includeRemoved: false };

test('R7: the export carries github_login under its own heading', () => {
	const csv = memberCsv([member('ada@example.org', 'OctoCat'), member('bob@example.org')], opts);
	const [head, ada, bob] = csv.trim().split(/\r?\n/);
	const at = head.split(',').indexOf(GITHUB_LABEL);
	assert.ok(at >= 0, head);
	assert.equal(ada.split(',')[at], 'OctoCat');
	assert.equal(bob.split(',')[at] ?? '', '');
	for (const variant of [
		{ includePrivate: true, includeRemoved: false },
		{ includePrivate: true, includeRemoved: true }
	]) {
		assert.ok(memberCsv([member('ada@example.org', 'OctoCat')], variant).includes(GITHUB_LABEL));
	}
});

test('R7: an export with no linked member is the file it was before', () => {
	const csv = memberCsv([member('ada@example.org'), member('bob@example.org')], opts);
	assert.ok(!csv.includes(GITHUB_LABEL));
	const { githubLogin: _, ...plain } = member('ada@example.org');
	assert.equal(memberCsv([plain], opts), memberCsv([member('ada@example.org')], opts));
});

test('R7: the import recognizes the GitHub column and never sets it', () => {
	const roster = [member('ada@example.org', 'kept'), member('bob@example.org')];
	const csv = memberCsv(
		[member('ada@example.org', 'attacker-pick'), member('bob@example.org', 'also-not-proven')],
		opts
	);
	const parsed = parseImport(csv, { mode: 'merge' });
	assert.deepEqual(parsed.errors, []);
	assert.ok(!parsed.keys.includes('github_login'), JSON.stringify(parsed.keys));
	assert.ok(
		parsed.warnings.some((w) => w.includes(GITHUB_LABEL) && /never imported/.test(w)),
		JSON.stringify(parsed.warnings)
	);
	for (const row of parsed.rows) {
		assert.ok(!Object.keys(row.values).some((k) => /github/i.test(k)), JSON.stringify(row.values));
	}
	const diff = diffImport(parsed, roster, 'merge');
	assert.equal(diff.changed.length, 0, JSON.stringify(diff.changed));

	// Nor under the column names, which the import treats as headings it does not know.
	const raw = parseImport('Email,github_user_id,github_login\r\nada@example.org,1,x\r\n', {
		mode: 'merge'
	});
	assert.deepEqual(raw.keys, []);
	assert.equal(raw.rows[0].values.github_user_id, undefined);
	assert.equal(raw.rows[0].values.github_login, undefined);
});

test('R7: the file decoder reads the GitHub column back as nothing to store', () => {
	const csv = memberCsv([member('ada@example.org', 'OctoCat')], opts);
	const [ada] = readMemberCsv(csv);
	assert.deepEqual(ada.values, { name: 'ada' });
	assert.ok(csv.includes('OctoCat'));
});

test('BRANCH-REGRESSION: duplicate GitHub (linked) columns report a parse error instead of throwing', () => {
	const parsed = parseImport(`Email,${GITHUB_LABEL},${GITHUB_LABEL}\r\nada@example.org,a,b\r\n`, {
		mode: 'merge'
	});
	assert.equal(parsed.errors.length, 1);
	assert.match(parsed.errors[0], /both read as "GitHub \(linked\)"/);
});

test('BRANCH-REGRESSION: x.GitHub (linked) does not collide with the linked GitHub export column', () => {
	const full = { includePrivate: true, includeRemoved: true };
	const row = (
		privateData: Record<string, unknown>,
		githubLogin: string | null = null
	): ExportMember => ({
		email: 'ada@example.org',
		status: 'active',
		data: { name: 'Ada' },
		privateData,
		githubLogin
	});

	const linked = memberCsv([row({ 'x.GitHub (linked)': 'kept' }, 'octocat')], full);
	const [head] = parseCsv(linked);
	assert.equal(new Set(head).size, head.length);
	assert.ok(head.includes('x.GitHub (linked)'), `headings: ${head.join(', ')}`);
	assert.ok(head.includes(GITHUB_LABEL), `headings: ${head.join(', ')}`);
	assert.equal(readMemberCsv(linked)[0].values['x.GitHub (linked)'], 'kept');

	const unlinked = memberCsv([row({ 'x.GitHub (linked)': 'kept' }, null)], full);
	assert.equal(readMemberCsv(unlinked)[0].values['x.GitHub (linked)'], 'kept');

	const parsed = parseImport(`Email,${GITHUB_LABEL}\r\nada@example.org,octocat\r\n`, {
		mode: 'merge',
		storedKeys: ['x.GitHub (linked)']
	});
	assert.deepEqual(parsed.keys, []);
	assert.equal(parsed.rows[0].values['x.GitHub (linked)'], undefined);
});

test('R7: the linked GitHub heading round-trips and no skin field can claim it', () => {
	assert.equal(columnHeading(GITHUB_KEY), GITHUB_LABEL);
	assert.equal(columnKey(GITHUB_LABEL), GITHUB_KEY);
	assert.equal(columnHeading('x.github (LINKED)'), 'x.github (LINKED)');
	const extra = (f: Partial<FieldDef>) => [
		...DEFAULT_FIELD_SCHEMA,
		{ key: 'k', label: 'K', type: 'text', visibility: 'members', order: 999, ...f } as FieldDef
	];
	assert.throws(() => columnHeading('x.Foo', extra({ label: 'github (linked)' })), /cannot be told apart/);
	assert.throws(() => columnHeading('x.Foo', extra({ key: GITHUB_KEY })), /reserves/);
});
