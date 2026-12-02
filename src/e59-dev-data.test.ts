import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';

import { SKIN_PREFIX } from '../scripts/check-neutral';
import { DEFAULT_FIELD_SCHEMA, isChecked, type FieldDef } from './lib/server/field-schema';
import { EVERY_ROLE_FIELDS, HISTORICAL_KEY_FIELDS } from './lib/server/field-schema-fake';
import {
	DEFAULT_CAST,
	LOGIN_ACCOUNTS,
	PERSONAS,
	PERSONA_DOMAIN,
	assertResetAllowed,
	castPersona,
	personaAdminSubjects,
	personaPatch,
	personasFor
} from './lib/server/personas';

// E59: a dev deployment on seeded data, with fixed identities whose sign-in
// mail lands in a capture inbox. The end-to-end sign-in is
// src/e59-mailpit-e2e.test.ts; the database side is
// src/lib/server/personas.pg.test.ts; deploy/run.sh and the overlay's settings
// layer are src/e59-run-settings.test.ts.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
type Service = Record<string, any>;
const services = (path: string) =>
	(parse(read(path), { merge: true }) as { services: Record<string, Service> }).services;

// The running skin, and two fixtures between them holding every role, type,
// option list and private field a community skin can declare.
const SCHEMAS: Record<string, readonly FieldDef[]> = {
	'running skin': DEFAULT_FIELD_SCHEMA,
	'every role': EVERY_ROLE_FIELDS.map((f, i) => ({ ...f, order: (i + 1) * 10 })),
	'option lists': HISTORICAL_KEY_FIELDS.map((f, i) => ({ ...f, order: (i + 1) * 10 }))
};

// The community's own files, reached by the prefix check-neutral derives so
// this file names no community. An exported core carries none.
const SITE = SKIN_PREFIX.split('/')[1];
const noSkin = !existsSync(join(ROOT, SKIN_PREFIX)) && 'this tree carries no community skin';

const filled = (v: unknown) =>
	Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v !== '' : v === true;

const CAST = [
	['Larry Wall', 'Perl'],
	['Linus Torvalds', 'Linux'],
	['Guido van Rossum', 'Python'],
	['Brian Behlendorf', 'Apache'],
	['Theo de Raadt', 'OpenBSD'],
	['Yukihiro Matsumoto', 'Ruby'],
	['Bruce Perens', 'Debian, Open Source Definition'],
	['Jeremy Allison', 'Samba'],
	['Eben Moglen', 'Software Freedom Law Center'],
	['Allison Randal', 'Open Source Initiative'],
	['Limor Fried', 'open hardware'],
	['Karen Sandler', 'Software Freedom Conservancy'],
	['Deb Nicholson', 'Python Software Foundation'],
	['Hong Phuc Dang', 'FOSSASIA'],
	['Dennis Ritchie', 'C, Unix'],
	['Brian Kernighan', 'Unix, AWK'],
	['Bill Joy', 'BSD, vi'],
	['Kirk McKusick', 'BSD, Fast File System'],
	['Michael Karels', 'BSD networking'],
	['Keith Bostic', 'BSD, Berkeley DB'],
	['Richard Stallman', 'GNU, Free Software Foundation'],
	['John Gilmore', 'Electronic Frontier Foundation, Cygnus'],
	['Paul Vixie', 'BIND, Internet Systems Consortium'],
	['Tim Berners-Lee', 'World Wide Web'],
	['Robert Cailliau', 'World Wide Web'],
	['Rob McCool', 'NCSA HTTPd'],
	['Lou Montulli', 'Lynx, Netscape'],
	['Jordan Hubbard', 'FreeBSD'],
	['Christine Peterson', 'coined "open source", Foresight Institute'],
	['Peter Eckersley', "Electronic Frontier Foundation, Let's Encrypt"]
];

test('E59 R2: two login accounts with exactly their grants, then the cast, one row each', () => {
	assert.equal(PERSONA_DOMAIN, 'example.test');
	assert.deepEqual(
		LOGIN_ACCOUNTS.map((p) => [p.email, `${p.given} ${p.family}`, p.kind]),
		[
			['admin@example.test', 'Test Admin', 'member'],
			['member@example.test', 'Test Member', 'member']
		]
	);
	const [admin, member] = LOGIN_ACCOUNTS;
	assert.ok(admin.superadmin && admin.groupAdmin);
	assert.ok(!member.superadmin && !member.groupAdmin);
	assert.deepEqual(personaAdminSubjects(), ['email:admin@example.test']);
	assert.deepEqual(
		PERSONAS.filter((p) => p.groupAdmin || p.superadmin).map((p) => p.email),
		['admin@example.test']
	);

	assert.deepEqual(PERSONAS, [...LOGIN_ACCOUNTS, ...DEFAULT_CAST]);
	assert.deepEqual(
		DEFAULT_CAST.map((p) => [`${p.given} ${p.family}`, p.knownFor]),
		CAST
	);
	assert.ok(DEFAULT_CAST.every((p) => /^\d{3}0s$/.test(p.decade ?? '')));
	assert.equal(new Set(PERSONAS.map((p) => p.email)).size, PERSONAS.length);
	for (const p of PERSONAS) {
		assert.match(p.email, /^[a-z0-9]+(-[a-z0-9]+)*@example\.test$/, p.email);
	}

	// One cast row per situation a tester needs; the rest are ordinary members.
	const roles = DEFAULT_CAST.map((p) => p.role);
	for (const role of [
		'full-profile',
		'minimal-profile',
		'private-profile',
		'pending-request',
		'non-member'
	]) {
		assert.equal(roles.filter((r) => r === role).length, 1, role);
	}
	assert.equal(roles.filter((r) => r === 'member').length, DEFAULT_CAST.length - 5);
	const kind = Object.fromEntries(DEFAULT_CAST.map((p) => [p.role, p.kind]));
	assert.equal(kind['pending-request'], 'request');
	assert.equal(kind['non-member'], 'none');
});

test("E59 R2: a skin that exports a cast replaces core's, and the login accounts stay", () => {
	const row = {
		email: 'ada-example@example.test',
		given: 'Ada',
		family: 'Example',
		known_for: 'an invented project',
		decade: '2010s',
		role: 'private-profile' as const
	};
	const table = personasFor({ personas: [row] });
	assert.deepEqual(
		table.map((p) => p.email),
		['admin@example.test', 'member@example.test', 'ada-example@example.test']
	);
	assert.deepEqual(
		{ ...table[2] },
		{ ...castPersona(row), kind: 'member', profile: 'full', publicProfile: false }
	);
	assert.deepEqual(personasFor({}), PERSONAS);
	assert.throws(
		() => personasFor({ personas: [{ ...row, email: 'admin@example.test' }] }),
		/admin@example\.test appears twice/
	);
});

for (const [dir, schema] of Object.entries(SCHEMAS)) {
	const persona = (role: string) => PERSONAS.find((p) => p.role === role)!;

	test(`E59 R2 (${dir}): the full persona fills every private field but the photo`, () => {
		const patch = personaPatch(persona('full-profile'), schema);
		const privateFields = schema.filter((f) => f.visibility === 'private' && f.role !== 'avatar');
		assert.ok(privateFields.length, 'no private field to fill');
		for (const f of privateFields) assert.ok(filled(patch[f.key]), `${f.key} is empty`);
		for (const f of schema.filter((f) => f.role === 'avatar')) assert.ok(!(f.key in patch));
	});

	test(`E59 R2 (${dir}): the minimal persona fills nothing optional`, () => {
		const patch = personaPatch(persona('minimal-profile'), schema);
		const kept = new Set(['email', 'name', 'givenName', 'familyName']);
		for (const f of schema) {
			if (!(f.key in patch)) continue;
			const expected = f.required === true || kept.has(f.role ?? '');
			assert.equal(filled(patch[f.key]), expected, f.key);
		}
	});

	test(`E59 R2 (${dir}): no cast row has a photo, a true private value or a real contact`, () => {
		const contact = new Set(['url', 'email', 'links']);
		for (const p of DEFAULT_CAST) {
			const patch = personaPatch(p, schema);
			for (const f of schema) {
				const v = patch[f.key];
				if (f.role === 'avatar') assert.ok(!(f.key in patch), `${p.email} ${f.key}`);
				else if (f.role === 'affiliation') assert.equal(v, false, `${p.email} ${f.key}`);
				else if (contact.has(f.type) || (f.visibility === 'private' && !f.options)) {
					// Visibly invented: on an example domain, labeled Example, or empty.
					const text = typeof v === 'boolean' ? '' : JSON.stringify(v ?? '');
					assert.ok(
						v === false || text === '""' || text === '[]' || /example/i.test(text),
						`${p.email} ${f.key}=${text}`
					);
				}
			}
			const bio = schema.find((f) => f.role === 'bio');
			if (bio && p.profile !== 'minimal') {
				assert.equal(
					patch[bio.key],
					`Known for ${p.knownFor}, which started in the ${p.decade}. ` +
						'Every other value in this profile is invented.'
				);
			}
		}
	});

	test(`E59 R2 (${dir}): only the private persona's profile is withheld from public pages`, () => {
		const optIn = schema.find((f) => f.role === 'publicProfile');
		if (!optIn) return;
		assert.equal(isChecked(personaPatch(persona('full-profile'), schema)[optIn.key]), true);
		assert.equal(personaPatch(persona('private-profile'), schema)[optIn.key], false);
	});
}

test('E59 R3: the seed refuses a reset unless LOREM_ENVIRONMENT=dev', () => {
	for (const value of [undefined, '', 'prod', 'production', 'DEV', ' dev']) {
		assert.throws(() => assertResetAllowed({ LOREM_ENVIRONMENT: value }), /LOREM_ENVIRONMENT=dev/);
	}
	assert.doesNotThrow(() => assertResetAllowed({ LOREM_ENVIRONMENT: 'dev' }));

	// The script exits before it opens a connection, so no database is needed.
	const tsx = join(ROOT, 'node_modules/.bin/tsx');
	const env = { ...process.env, LOREM_ENVIRONMENT: 'prod', POSTGRES_HOST: '192.0.2.1' };
	const refused = spawnSync(tsx, ['scripts/seed.ts', '--reset'], {
		cwd: ROOT,
		env,
		encoding: 'utf8'
	});
	assert.equal(refused.status, 3, refused.stderr);
	assert.match(refused.stderr, /runs only where LOREM_ENVIRONMENT=dev/);
	const bad = spawnSync(tsx, ['scripts/seed.ts', '--wipe'], { cwd: ROOT, env, encoding: 'utf8' });
	assert.equal(bad.status, 2, bad.stderr);
});

test('E59 R4: Mailpit is dev-only, on the project network, with SMTP published nowhere', () => {
	const prod = services('docker-compose.yml');
	const prodText = read('docker-compose.yml');
	assert.ok(!('mailpit' in prod));
	assert.doesNotMatch(prodText, /mailpit/i, 'production compose names mailpit');
	for (const s of Object.values(prod)) {
		assert.ok(!s.networks || !JSON.stringify(s.networks).includes('mailpit'));
		assert.ok(!s.extra_hosts, 'an extra_hosts entry could make a name resolve');
	}

	const dev = services('deploy/mailpit.compose.yml');
	const mp = dev.mailpit;
	assert.match(mp.image, /^axllent\/mailpit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
	assert.equal(mp.network_mode, undefined);
	assert.equal(mp.networks, undefined);
	assert.deepEqual(mp.ports, ['${LOREM_BIND_ADDR:-127.0.0.1}:${LOREM_MAIL_UI_PORT:-5891}:8025']);
	assert.equal(mp.expose, undefined);
	assert.equal(mp.environment.MP_SMTP_REQUIRE_STARTTLS, 'true');
	assert.equal(mp.environment.MP_SMTP_RELAY_ALL, undefined, 'a capture inbox relays nothing');
	assert.equal(mp.read_only, true);
	assert.deepEqual(mp.cap_drop, ['ALL']);
	assert.equal(dev['lorem-host'].environment.NODE_EXTRA_CA_CERTS, '/mailpit-tls/cert.pem');

	// Production's env templates name no mailpit.
	const templates = ['.env.example', ...(noSkin ? [] : [`${SKIN_PREFIX}deploy/env.example`])];
	for (const file of templates) {
		assert.doesNotMatch(read(file), /^\s*SMTP_HOST\s*=\s*mailpit/im, file);
	}
	assert.match(
		read('deploy/deploy.env.example'),
		/^#COMPOSE_FILE=docker-compose\.yml:deploy\/mailpit\.compose\.yml$/m
	);
});

test('E59 R5: Mailpit serves under /_mail/ and asks for the site gate password', () => {
	const mp = services('deploy/mailpit.compose.yml').mailpit;
	assert.equal(mp.environment.MP_WEBROOT, '/_mail/');
	assert.match(mp.environment.MP_UI_AUTH, /^tester:\$\{SITE_GATE_PASSWORD:\?[^}]+\}$/);
});

test(
	"E59 R5: dev's virtual host serves the inbox at /_mail/, and dev's gate is on",
	{ skip: noSkin },
	() => {
		const nginx = read(`${SKIN_PREFIX}deploy/nginx/dev-${SITE}.conf`);
		const block = nginx.match(/location \/_mail\/ \{([\s\S]*?)\n {4}\}/)?.[1] ?? '';
		assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:5891;/);
		assert.match(block, /proxy_set_header Upgrade \$http_upgrade;/);
		assert.match(nginx, new RegExp(`server_name dev\\.${SITE}\\.com;[\\s\\S]*location /_mail/`));

		assert.match(read(`${SKIN_PREFIX}RUNBOOK.md`), /^LOREM_MAIL_UI_PORT=5891$/m);

		// The tester password and the settings beside it are tracked, once, and
		// declare dev; the host's secrets template names none of them.
		const settings = read(`${SKIN_PREFIX}deploy/dev.env`);
		assert.match(settings, /^LOREM_ENVIRONMENT=dev$/m);
		assert.match(settings, /^SITE_GATE=password$/m);
		assert.match(settings, /^SITE_GATE_PASSWORD=[!-~]+$/m);
		assert.match(settings, /^ADMIN_SUBJECTS=email:admin@example\.test$/m);
		// The account's .env holds secrets alone, so the hostname pair the deploy
		// requires comes from here.
		assert.match(settings, new RegExp(`^ORIGIN=https://dev\\.${SITE}\\.com$`, 'm'));
		assert.match(settings, new RegExp(`^PUBLIC_BASE_DOMAIN=${SITE}\\.com$`, 'm'));
		assert.doesNotMatch(settings, /^(SESSION_SECRET|POSTGRES_PASSWORD)=/m);
		assert.doesNotMatch(read(`${SKIN_PREFIX}deploy/env.example`), /^SITE_GATE_PASSWORD=./m);
	}
);

test(
	'E59 R7: the site runbook lists personas, the inbox and the reset, and no secret',
	{ skip: noSkin },
	() => {
		const runbook = read(`${SKIN_PREFIX}RUNBOOK.md`);
		const section = runbook.split(/^## Dev data$/m)[1]?.split(/^## /m)[0] ?? '';
		assert.ok(section, 'no Dev data section');
		// Opens on where the password is, how to sign in, and the two accounts.
		const opening = section.split(/^\*\*Cast/m)[0];
		assert.match(opening, new RegExp(`${SKIN_PREFIX}deploy/dev\\.env`));
		assert.match(opening, /request a link/i);
		for (const p of LOGIN_ACCOUNTS) assert.ok(opening.includes(`\`${p.email}\``), p.email);
		for (const p of PERSONAS) {
			assert.match(section, new RegExp(`\`${p.email}\`[^\n]*\\|[^\n]*${p.role}`), p.email);
		}
		assert.ok(section.includes(`https://dev.${SITE}.com/_mail/`), 'no inbox URL');
		assert.match(section, /every dev deploy[^.]*reset/i);
		assert.match(section, /deploy\/run\.sh seed --reset/);
		assert.doesNotMatch(section, /token=/);
	}
);

test('E59 R7: docs/deployment.md describes the dev-data pattern for any community', () => {
	const deployment = read('docs/deployment.md');
	const dev = deployment.split(/^## Dev data$/m)[1]?.split(/^## /m)[0] ?? '';
	assert.ok(dev, 'no Dev data section in docs/deployment.md');
	assert.match(dev, /Never copy production's database into dev/);
	assert.match(dev, /COMPOSE_FILE=docker-compose\.yml:deploy\/mailpit\.compose\.yml/);
	assert.match(dev, /pnpm seed --personas/);
	assert.match(dev, /deploy\/run\.sh seed --reset/);
	for (const p of LOGIN_ACCOUNTS) assert.ok(dev.includes(`\`${p.email}\``), p.email);
	assert.match(dev, /`personas`/);
	assert.match(dev, /private repositor/);
});
