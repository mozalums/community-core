import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import path from 'node:path';
import { after, test } from 'node:test';
import { build } from 'vite';
import { compile } from 'svelte/compiler';
import { launchChromium } from '../../../scripts/chromium';

const component = path.join(import.meta.dirname, 'EmailChange.svelte');
const bundle = await build({
	configFile: false,
	logLevel: 'silent',
	plugins: [{
		name: 'email-change-passkey-harness',
		resolveId: (id: string) => id === 'entry' ? id : undefined,
		load(id: string) {
			if (id === 'entry') return `import { mount, flushSync } from 'svelte';
import EmailChange from ${JSON.stringify(component)};
mount(EmailChange, { target: document.body, props: {
	emailChange: { reauth: 'passkey', email: 'pat@example.org' },
	endpoint: '/members/member/email', returnTo: '/members/member/edit'
} });
flushSync();`;
		},
		transform(code: string, id: string) {
			if (id.endsWith('.svelte')) return compile(code, { filename: id, generate: 'client' }).js.code;
		}
	}],
	build: { write: false, minify: false, rollupOptions: { input: 'entry', output: { format: 'iife', name: 'Harness' } } }
});
const script = (bundle as { output: { type: string; code: string }[] }).output.find(x => x.type === 'chunk')!.code;
const browser = await launchChromium();
after(() => browser.close());

for (const verifies of [false, true]) {
	test(`B39 R2: email-change passkey sign-in explains ${verifies ? 'a server UV refusal' : 'a key without UV'}`, async () => {
		const page = await browser.newPage();
		try {
			let assertions = 0;
			await page.route('http://localhost/**', async route => {
				if (new URL(route.request().url()).pathname === '/auth/passkey') {
					const body = route.request().postDataJSON();
					if (body.step === 'options') return route.fulfill({ json: {
						challenge: randomBytes(32).toString('base64url'), rpId: 'localhost',
						allowCredentials: [], userVerification: 'required', timeout: 60000
					} });
					assertions++;
					return route.fulfill({ status: 401, json: { error: 'user_verification' } });
				}
				return route.fulfill({ contentType: 'text/html', body: `<!doctype html><body><script>${script.replaceAll('</script', '<\\/script')}</script></body>` });
			});
			const cdp = await page.context().newCDPSession(page);
			await cdp.send('WebAuthn.enable', { enableUI: false });
			const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
				protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
				hasUserVerification: verifies, isUserVerified: verifies, automaticPresenceSimulation: true
			} });
			const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
			await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
				credentialId: randomBytes(16).toString('base64'), isResidentCredential: true,
				rpId: 'localhost', privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
				userHandle: randomBytes(16).toString('base64'), signCount: 0
			} });
			await page.goto('http://localhost/');
			await page.getByRole('button', { name: 'Confirm with a passkey' }).click();
			const alert = page.getByRole('alert');
			await alert.waitFor({ timeout: 10000 });
			assert.equal(assertions, verifies ? 1 : 0);
			assert.match((await alert.textContent()) ?? '', /PIN|fingerprint|face|user verification/i);
		} finally {
			await page.close();
		}
	});
}
