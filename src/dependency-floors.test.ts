import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

// The first release clearing each high-severity advisory `pnpm audit --prod`
// reported against core v0.1.8 (docs-internal security review, 2026-11-24).
// Read from the lockfile, so a regenerated or hand-merged lock that slides a
// package back fails here without a network round trip.
const FLOORS: Record<string, string> = {
	devalue: '5.9.3',
	'markdown-it': '14.3.3',
	'linkify-it': '5.0.2',
	yaml: '2.8.3',
	axios: '1.20.0',
	'follow-redirects': '1.16.2',
	'form-data': '4.0.6',
	'mailgun.js': '14.0.0'
};

const lock = parse(readFileSync('pnpm-lock.yaml', 'utf8')) as {
	packages: Record<string, unknown>;
};

function resolved(name: string): string[] {
	return Object.keys(lock.packages)
		.filter((key) => key.startsWith(`${name}@`))
		.map((key) => key.slice(name.length + 1).split('(')[0]);
}

function atLeast(version: string, floor: string): boolean {
	const a = version.split(/[.-]/).slice(0, 3).map(Number);
	const b = floor.split('.').map(Number);
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return true;
}

for (const [name, floor] of Object.entries(FLOORS)) {
	test(`E55: every ${name} in pnpm-lock.yaml resolves to ${floor} or later`, () => {
		const versions = resolved(name);
		assert.ok(versions.length > 0, `${name} is not in pnpm-lock.yaml`);
		for (const v of versions) assert.ok(atLeast(v, floor), `${name}@${v} is below ${floor}`);
	});
}

test('E55 R1: the devalue override comment identifies its advisory', () => {
  const workspace = readFileSync('pnpm-workspace.yaml', 'utf8');
  const overrides = parse(workspace).overrides ?? {};
  if (!Object.keys(overrides).some((key) => key === 'devalue' || key.startsWith('devalue@'))) return;
  const comment = workspace.match(/((?:^#[^\n]*\n)+)^overrides:/m)?.[1] ?? '';
  assert.match(comment, /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/,
    'R1 requires the devalue override comment to identify an advisory; generic "GHSA high-severity advisories" names none');
});
