import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_DEST, destForLog, safeLocalPath } from './callback-path';

// A magic-link token rides in a query string, and a callbackUrl is a path a
// visitor supplies, so `/members?token=…` is a legal thing for someone to ask us
// to store and later log. This is the value that survives into the log stream,
// joined from parts so a secret scanner reading the source does not take it for one.
const TOKEN = ['Zm9vYmFyYmF6cXV4', 'MTIzNDU2Nzg5MGFi', 'Y2RlZmdoaWprbG1ub3A'].join('');

test('a same-origin path is kept verbatim', () => {
	assert.equal(safeLocalPath('/group/moz/members'), '/group/moz/members');
	assert.equal(safeLocalPath('/members?tab=recent'), '/members?tab=recent');
});

test('anything that could leave the origin falls back', () => {
	for (const hostile of [
		'https://evil.example/steal',
		'//evil.example/steal',
		'/\\evil.example/steal',
		'members',
		'',
		null,
		undefined
	]) {
		assert.equal(safeLocalPath(hostile), DEFAULT_DEST, `${hostile} survived as a destination`);
	}
	assert.equal(safeLocalPath(null, '/'), '/', 'the caller-supplied fallback was ignored');
});

// Each of these passed the old string-prefix checks or sits one parser quirk
// away from them. The browser strips tab, CR and LF anywhere in a URL and reads
// a backslash as `/`, so `/\t/evil.example` lands on https://evil.example/.
test('a value the URL parser resolves off-origin falls back', () => {
	for (const hostile of [
		decodeURIComponent('/%09/evil.example'),
		'/\t/evil.example',
		'/\n/evil.example',
		'/\r/x',
		'/\\\\evil.example',
		'//evil.example',
		decodeURIComponent('/%5C%5Cevil.example'),
		'https://evil.example',
		'javascript:alert(1)'
	]) {
		assert.equal(safeLocalPath(hostile), DEFAULT_DEST, `${JSON.stringify(hostile)} survived`);
	}
});

test('a NUL stays inside the path rather than reaching the header raw', () => {
	const dest = safeLocalPath('/\u0000/x');
	assert.equal(dest, '/%00/x');
	assert.equal(new URL(dest, 'https://www.example.org').origin, 'https://www.example.org');
});

test('a legitimate path, query and fragment survive unchanged', () => {
	assert.equal(safeLocalPath('/group/g/members?q=a#top'), '/group/g/members?q=a#top');
});

test('the logged destination carries no query string', () => {
	const line = destForLog(safeLocalPath(`/members?token=${TOKEN}`));
	assert.equal(line, '/members');
	assert.ok(!line.includes(TOKEN), 'a token reached the log stream through callbackUrl');
});

test('the logged destination carries no fragment', () => {
	assert.equal(destForLog('/group/moz/members#roster'), '/group/moz/members');
});

// The whole point of the field: two members who signed in from different pages
// have to be distinguishable after the fact.
test('the logged destination still separates a deep link from the default', () => {
	assert.notEqual(destForLog('/group/moz/members'), destForLog(DEFAULT_DEST));
	assert.equal(destForLog(DEFAULT_DEST), '/members');
});

// A second copy of the redirect rule drifts from this one: the group landing
// page once carried an inline version that missed `/\`. Every caller goes
// through safeLocalPath, so the rule's tell-tale check appears in one file.
test('no file outside callback-path.ts re-implements the redirect check', async () => {
	const { readdir, readFile } = await import('node:fs/promises');
	const { join } = await import('node:path');
	const root = new URL('..', import.meta.url).pathname;
	const offenders: string[] = [];
	for (const entry of await readdir(root, { recursive: true })) {
		if (!/\.(ts|svelte)$/.test(entry) || entry.endsWith('callback-path.ts')) continue;
		if (entry.endsWith('.test.ts')) continue;
		const source = await readFile(join(root, entry), 'utf8');
		if (/startsWith\(\s*['"]\/\/['"]\s*\)/.test(source)) offenders.push(entry);
	}
	assert.deepEqual(offenders, [], 'call safeLocalPath instead of copying its check');
});

// Every place a visitor-influenced destination becomes a navigation, with the
// expression that has to carry the check. A value judged once upstream and
// trusted at the sink is judged by whatever rule was current when it was
// stored: magic and email-change links outlive a deploy.
test('every redirect sink passes its destination through safeLocalPath', async () => {
	const { readFile } = await import('node:fs/promises');
	const sinks: [string, RegExp][] = [
		['routes/(auth)/login/+page.server.ts', /callbackUrl = safeLocalPath\(url\.searchParams/],
		[
			'routes/(auth)/auth/magic/+page.server.ts',
			/redirect\(303, safeLocalPath\(payload\.callbackUrl\)\)/
		],
		[
			'routes/(auth)/auth/email/+page.server.ts',
			/redirect\(303, safeLocalPath\(outcome\.callbackUrl\)\)/
		],
		['routes/(auth)/auth/passkey/+server.ts', /dest = safeLocalPath\(/],
		['lib/components/PasskeySignIn.svelte', /location\.assign\(safeLocalPath\(redirect\)\)/],
		['routes/(auth)/logout/+server.ts', /redirect\(303, safeLocalPath\(/],
		['lib/server/email-change.ts', /callbackUrl: safeLocalPath\(args\.returnTo\)/],
		['routes/group/[slug]/+page.svelte', /loginCallback = \$derived\(safeLocalPath\(/],
		[
			'lib/server/site-gate.ts',
			/location: safeLocalPath\(`\$\{event\.url\.pathname\}\$\{event\.url\.search\}`/
		]
	];
	const root = new URL('..', import.meta.url);
	const missing: string[] = [];
	for (const [file, pattern] of sinks) {
		const source = await readFile(new URL(file, root), 'utf8');
		if (!pattern.test(source)) missing.push(file);
	}
	assert.deepEqual(missing, [], 'a redirect sink stopped routing through safeLocalPath');
});

// The group landing page hands its sign-in modal a destination built from
// ?next=. Rendering the real page with LoginModal swapped for a stub that
// prints the prop observes the value the modal would submit, whatever
// expression the page uses to produce it.
test('the group page hands LoginModal a fallback for /\\evil.example', async () => {
	const { startViteServer } = await import('$lib/server/vite-test-server');
	const stubs: Record<string, string> = {
		'/src/lib/components/LoginModal.svelte':
			'<script>let { callbackUrl } = $props();</script><output data-callback={callbackUrl}></output>',
		'/src/lib/components/Landing.svelte': '<script>let {} = $props();</script>'
	};
	const server = await startViteServer({
		server: { middlewareMode: true, watch: null, hmr: false },
		appType: 'custom',
		plugins: [
			{
				name: 'stub-group-page-children',
				enforce: 'pre',
				load(id) {
					if (id.includes('?')) return undefined;
					const hit = Object.keys(stubs).find((path) => id.endsWith(path));
					return hit ? stubs[hit] : undefined;
				}
			}
		]
	});
	try {
		const { default: Page } = await server.ssrLoadModule('/src/routes/group/[slug]/+page.svelte');
		const { render } = await server.ssrLoadModule('svelte/server');
		const store = <T>(value: T) => ({
			subscribe(fn: (v: T) => void) {
				fn(value);
				return () => {};
			}
		});
		const modalCallback = (pathname: string, next: string): string => {
			const url = new URL(`http://localhost${pathname}`);
			url.searchParams.set('next', next);
			const context = new Map([
				[
					'__svelte__',
					{
						page: store({ url, params: { slug: 'example' } }),
						navigating: store(null),
						updated: store(false)
					}
				]
			]);
			const data = { group: { slug: 'example', name: 'Example' }, user: null, member: false };
			const body: string = render(Page, { props: { data }, context }).body;
			const match = body.match(/data-callback="([^"]*)"/);
			assert.ok(match, 'the group page rendered no LoginModal for a guest');
			return match[1].replaceAll('&amp;', '&');
		};

		assert.equal(modalCallback('/', '/\\evil.example'), '/members');
		assert.equal(modalCallback('/group/example', '/\\evil.example'), '/group/example/members');
		assert.equal(modalCallback('/', '//evil.example'), '/members');
		assert.equal(
			modalCallback('/group/example', '/group/example/admin'),
			'/group/example/admin',
			'a same-origin destination was discarded'
		);
	} finally {
		await server.close();
	}
});

// Sent back by review verbatim; kept byte-for-byte so the reproduction stays recognizable.
// prettier-ignore
test('normalizing a local callback must not turn it into an external redirect', () => {
  const callback = '/a/..//evil.example';
  const dest = safeLocalPath(callback);
  console.log(JSON.stringify({ callback, dest, browser: new URL(dest, 'https://www.example.org').href }));
  assert.equal(new URL(dest, 'https://www.example.org').origin, 'https://www.example.org');
});

// The guarantee every caller relies on is about the returned string, not the
// input: parsed again against whatever origin serves it, it stays there, and
// running the helper on its own output changes nothing. The PasskeySignIn
// client re-checks a value the server already returned, so the second property
// is the one that makes that double check mean anything.
test('every returned value stays origin-relative when parsed again', () => {
	for (const input of [
		'/a/..//evil.example',
		'/a/%2e%2e//evil.example',
		'/a/%2E%2E//evil.example',
		'/a/.%2e//evil.example',
		'//callback.invalid//evil.example',
		'/a/..//callback.invalid//evil.example',
		'/a/..//recheck.invalid//evil.example',
		'/a/..\\/evil.example',
		'/a/../\\evil.example',
		'/a/..//evil.example?x#y',
		'/./\t/evil.example',
		'/\u0000/x',
		'/group/g/members?q=a#top',
		'/members?next=//evil.example',
		'/members#//evil.example'
	]) {
		const once = safeLocalPath(input);
		assert.equal(safeLocalPath(once), once, `${JSON.stringify(input)} is not a fixed point`);
		for (const origin of ['https://www.example.org', 'http://localhost:5173']) {
			assert.equal(
				new URL(once, origin).origin,
				origin,
				`${JSON.stringify(input)} became ${JSON.stringify(once)}, which leaves ${origin}`
			);
		}
	}
	assert.equal(safeLocalPath(safeLocalPath('/a/..//callback.invalid//evil.example')), DEFAULT_DEST);
	assert.equal(safeLocalPath('/members?next=//evil.example'), '/members?next=//evil.example');
});
