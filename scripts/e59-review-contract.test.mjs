import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const { PERSONAS, personaAdminSubjects } = await import(pathToFileURL(resolve('src/lib/server/personas.ts')));
const { SKIN_PREFIX } = await import(pathToFileURL(resolve('scripts/check-neutral.ts')));
const siteRoot = SKIN_PREFIX.replace(/\/$/, '');
const siteOnly = {skip: !existsSync(siteRoot)};
const read = (file) => readFileSync(file, 'utf8');
const CAST = ['Larry Wall', 'Linus Torvalds', 'Guido van Rossum', 'Brian Behlendorf', 'Theo de Raadt', 'Yukihiro Matsumoto', 'Bruce Perens', 'Jeremy Allison', 'Eben Moglen', 'Allison Randal', 'Limor Fried', 'Karen Sandler', 'Deb Nicholson', 'Hong Phuc Dang', 'Dennis Ritchie', 'Brian Kernighan', 'Bill Joy', 'Kirk McKusick', 'Michael Karels', 'Keith Bostic', 'Richard Stallman', 'John Gilmore', 'Paul Vixie', 'Tim Berners-Lee', 'Robert Cailliau', 'Rob McCool', 'Lou Montulli', 'Jordan Hubbard', 'Christine Peterson', 'Peter Eckersley'];

test('R2: two tester identities and the complete cast', () => {
  assert.equal(PERSONAS.length, 32, 'two login accounts plus thirty cast entries');
  const admin = PERSONAS.find(p => p.email === 'admin@example.test');
  const member = PERSONAS.find(p => p.email === 'member@example.test');
  assert.equal(`${admin?.given} ${admin?.family}`, 'Test Admin');
  assert.equal(`${member?.given} ${member?.family}`, 'Test Member');
  assert.equal(admin.groupAdmin, true);
  assert.equal(admin.superadmin, true);
  assert.equal(Boolean(member.groupAdmin || member.superadmin), false);
  assert.deepEqual(personaAdminSubjects(), ['email:admin@example.test']);
  assert.deepEqual(PERSONAS.filter(p => p !== admin && p !== member).map(p => `${p.given} ${p.family}`).sort(), [...CAST].sort());
  assert.ok(PERSONAS.every(p => /^[\x00-\x7f]+@example\.test$/.test(p.email)));
});

test('R4 R5: tracked site settings supply the dev password and Mailpit configuration', siteOnly, () => {
  const files = execFileSync('git', ['ls-files', `${siteRoot}/deploy`], {encoding:'utf8'}).trim().split('\n');
  const settings = files.filter(f => /^SITE_GATE_PASSWORD=.+$/m.test(read(f)));
  assert.equal(settings.length, 1, `expected one tracked dev settings file, found ${JSON.stringify(settings)}`);
  const env = read(settings[0]);
  for (const line of ['LOREM_ENVIRONMENT=dev', 'SITE_GATE=password', 'MAIL_TRANSPORT=smtp', 'SMTP_HOST=mailpit', 'ADMIN_SUBJECTS=email:admin@example.test']) assert.ok(env.split('\n').includes(line), line);
});

test('R7: the runbook gives the contracted login accounts and the automatic reset', siteOnly, () => {
  const section = read(`${siteRoot}/RUNBOOK.md`).split(/^## Dev data$/m)[1]?.split(/^## /m)[0] ?? '';
  for (const email of ['admin@example.test', 'member@example.test']) assert.ok(section.includes('`' + email + '`'), `missing ${email}`);
  assert.match(section, /every dev deploy[^.]*reset|every deploy[^.]*reset|each dev deploy[^.]*reset/i);
  assert.match(section, /deploy\/run\.sh seed --reset/);
});

test('R7: community documentation explains skin-owned personas and private dev settings', () => {
  const section = read('docs/deployment.md').split(/^## Dev data$/m)[1]?.split(/^## /m)[0] ?? '';
  assert.match(section, /export[^.]*persona[^.]*skin|skin[^.]*export[^.]*persona/i);
  assert.match(section, /private repositor/i);
});
