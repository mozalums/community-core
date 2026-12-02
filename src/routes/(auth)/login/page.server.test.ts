import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { isRedirect } from '@sveltejs/kit';

// A signed-in visitor is redirected before the page renders, so the callbackUrl
// in the query string reaches the Location header with no click in between.
// magic-link.ts reaches `$app/environment`, which the test runner cannot load.

mock.module('$lib/server/magic-link', {
	namedExports: { sendMagicLink: async () => ({ ok: true }) }
});
mock.module('$lib/server/client-address', { namedExports: { clientAddress: () => '192.0.2.1' } });

const { load } = await import('./+page.server');

async function signedInRedirect(search: string): Promise<{ status: number; location: string }> {
	const url = new URL(`https://www.example.org/login${search}`);
	try {
		await (load as unknown as (e: unknown) => Promise<unknown>)({
			url,
			locals: { user: { email: 'nomi@example.org' } }
		});
	} catch (e) {
		if (isRedirect(e)) return { status: e.status, location: e.location };
		throw e;
	}
	assert.fail('a signed-in visitor was not redirected');
}

test('a tab after the slash in callbackUrl redirects to the fallback', async () => {
	const res = await signedInRedirect('?callbackUrl=/%09/evil.example');
	assert.equal(res.status, 303);
	assert.equal(res.location, '/members');
});

test('a same-origin callbackUrl still lands where it pointed', async () => {
	const res = await signedInRedirect('?callbackUrl=%2Fgroup%2Fg%2Fmembers%3Fq%3Da%23top');
	assert.equal(res.location, '/group/g/members?q=a#top');
});

test('a callbackUrl that normalizes to a scheme-relative path stays on-site', async () => {
	const url = new URL('https://www.example.org/login');
	const res = await signedInRedirect('?callbackUrl=%2Fa%2F..%2F%2Fevil.example');
	assert.equal(res.status, 303);
	assert.equal(new URL(res.location, url).origin, url.origin);
	assert.equal(res.location, '/members');
});
