import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// What mail.ts asks the module graph for, recorded at resolution so a static
// import shows up the moment the module loads, before any code runs.
const requested: string[] = [];
const sent: Record<string, unknown>[] = [];
let constructed = 0;
Object.assign(globalThis, {
	__e55Mailgun: { sent, construct: () => constructed++ }
});

const stub = (source: string) => ({
	url: 'data:text/javascript,' + encodeURIComponent(source),
	shortCircuit: true
});
registerHooks({
	resolve(specifier, context, next) {
		requested.push(specifier);
		if (specifier === '$env/dynamic/private' || specifier === '$env/dynamic/public')
			return stub('export const env = process.env;');
		if (specifier === 'mailgun.js') {
			return stub(`export default class {
				constructor() { globalThis.__e55Mailgun.construct(); }
				client() {
					return { messages: { create: async (domain, m) => { globalThis.__e55Mailgun.sent.push(m); } } };
				}
			}`);
		}
		return next(specifier, context);
	}
});

delete process.env.MAIL_TRANSPORT;
const mail = await import('./mail');

test('E55 R3: loading mail.ts on SMTP neither imports nor constructs the Mailgun client', () => {
	assert.equal(mail.mailTransport(), 'smtp');
	mail.assertMailConfig();
	mail.mailConfigured();
	assert.ok(!requested.includes('mailgun.js'), 'mail.ts imported mailgun.js at module load');
	assert.ok(!requested.includes('form-data'), 'mail.ts imported form-data at module load');
	assert.equal(constructed, 0);
});

test('E55 R3: MAIL_TRANSPORT=mailgun loads and constructs the client on first send, once', async () => {
	const saved = { ...process.env };
	Object.assign(process.env, {
		MAIL_TRANSPORT: 'mailgun',
		MAIL_DOMAIN: 'mg.example.org',
		MAILGUN_PRIVATE: 'test-no-network'
	});
	try {
		const msg = { fromName: 'Example', to: ['a@example.org'], subject: 's', text: 't' };
		await mail.sendMail({ ...msg, tag: 'approved' });
		await mail.sendMail({ ...msg, tag: 'login' });
		assert.ok(requested.includes('mailgun.js'));
		assert.equal(constructed, 1);
		assert.equal(sent.length, 2);
		assert.equal(sent[1]['o:tracking'], 'no');
	} finally {
		process.env = saved;
	}
});
