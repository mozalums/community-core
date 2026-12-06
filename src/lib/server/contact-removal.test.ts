import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// B16: the contact relay is deleted, not hidden. It sent mail on the domain the
// sign-in links arrive from, for a page that never existed, so the claim is
// about what is absent from the tree. Every path resolves from this file.

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const exists = (rel: string) => existsSync(join(ROOT, rel));

function sources(dir: string): string[] {
	const out: string[] = [];
	for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		const rel = join(dir, e.name);
		if (e.isDirectory()) out.push(...sources(rel));
		else if (join(ROOT, rel) !== SELF) out.push(rel);
	}
	return out;
}
const hits = (re: RegExp, files: string[]) => files.filter((f) => re.test(read(f)));

test('R1: no route answers /api/contact or /contact', () => {
	assert.ok(!exists('src/routes/api/contact'), 'src/routes/api/contact still exists');
	assert.ok(!exists('src/routes/contact'), 'src/routes/contact exists');
	const linking = /href=["'{`]\/contact\b/;
	assert.deepEqual(hits(linking, sources('src')), [], 'a file still links to /contact');
	assert.ok(linking.test('<a href="/contact">'), 'the pattern misses');
});

test('R4: sendContactEmail is gone and nothing in src/ or deploy/ names /api/contact', () => {
	assert.doesNotMatch(read('src/lib/server/email.ts'), /sendContactEmail/);
	const tree = [...sources('src'), ...sources('deploy')];
	assert.deepEqual(hits(/\/api\/contact\b/, tree), [], 'a file still names /api/contact');
	assert.deepEqual(hits(/\bsendContactEmail\b/, tree), [], 'a file still names sendContactEmail');
	assert.deepEqual(
		hits(/\bCONTACT_TO_EMAIL\b/, [...tree, '.env.example']),
		[],
		'CONTACT_TO_EMAIL is read or documented with nothing behind it'
	);
	assert.doesNotMatch(read('src/lib/server/mail.ts'), /'contact'/, 'MailTag still has contact');
});
