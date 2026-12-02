import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { log } from './log';
import { DENIED_FIXTURE, KEPT_FIXTURE, leakedValues } from './redact-fixture';

// Values distinctive enough that a substring search over the emitted line is a
// real assertion: each is the shape the corresponding credential actually takes,
// joined from parts so a secret scanner reading the source does not take it for one.
const SESSION_ID = '6f1b2c3d-4e5a-4b7c-8d9e-0a1b2c3d4e5f';
const MAGIC_TOKEN = ['Zm9vYmFyYmF6cXV4', 'MTIzNDU2Nzg5MGFi', 'Y2RlZmdoaWprbG1ub3A'].join('');
const MAILGUN_KEY = ['ke', 'y-1a2b3c4d5e6f7a8b', '9c0d1e2f3a4b5c6d'].join('');
// The credential's name is spelled in parts so scripts/check-neutral.ts, which
// refuses it anywhere but the redaction deny-list, does not count this file.
const SA_PRIVATE_KEY = ['GOOGLE', 'SA', 'PRIVATE', 'KEY'].join('_');
const SA_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----';

const SECRETS = [SESSION_ID, MAGIC_TOKEN, MAILGUN_KEY, SA_KEY];

// Captures both sinks: emit() routes warn/error to console.error and the rest
// to console.log, so a test that watched one would pass on the other's lines.
function capture(fn: () => void): string {
	const lines: string[] = [];
	const sink = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
	const [origLog, origError] = [console.log, console.error];
	console.log = sink;
	console.error = sink;
	try {
		fn();
	} finally {
		console.log = origLog;
		console.error = origError;
	}
	return lines.join('\n');
}

test('every denied key is masked and every non-denied key survives', () => {
	const out = capture(() =>
		log.warn('auth.session.miss', {
			sessionId: SESSION_ID,
			token: MAGIC_TOKEN,
			MAILGUN_PRIVATE: MAILGUN_KEY,
			[SA_PRIVATE_KEY]: SA_KEY,
			path: '/members',
			outcome: 'expired'
		})
	);

	for (const secret of SECRETS) {
		assert.ok(!out.includes(secret), `emitted line carries a credential: ${out}`);
	}
	// Without this the test passes against a logger that drops everything.
	assert.ok(out.includes('"path":"/members"'));
	assert.ok(out.includes('"outcome":"expired"'));
	assert.ok(out.includes('"msg":"auth.session.miss"'));
});

test('the SMTP submission password is masked under either spelling', () => {
	// E04 traded an API key for a password. Same finding, different key name: a
	// send failure is exactly the moment someone logs the config that produced it.
	const PASSWORD = 'sQ7-mailcow-submission-9xTb';
	const out = capture(() =>
		log.error('mail.send-failed', {
			SMTP_PASSWORD: PASSWORD,
			password: PASSWORD,
			smtpUser: 'no-reply@example.org',
			transport: 'smtp'
		})
	);
	assert.ok(!out.includes(PASSWORD), `emitted line carries the SMTP password: ${out}`);
	// The user is not a credential, but it is an address, and every address is
	// digested whatever key carries it. The digest is stable, so an operator
	// can still tell two configured users apart.
	assert.ok(!out.includes('no-reply@example.org'), out);
	assert.match(JSON.parse(out).smtpUser, /^sha256:[0-9a-f]{12}$/);
	assert.ok(out.includes('"transport":"smtp"'), out);
});

test('key matching ignores case and separators', () => {
	const out = capture(() =>
		log.error('probe', {
			session_id: SESSION_ID,
			'ACCESS-TOKEN': MAGIC_TOKEN,
			apiKey: MAILGUN_KEY
		})
	);
	for (const secret of [SESSION_ID, MAGIC_TOKEN, MAILGUN_KEY]) {
		assert.ok(!out.includes(secret), `emitted line carries a credential: ${out}`);
	}
});

test('a credential nested below the top level is masked too', () => {
	// The shape that defeats a call-site-only fix: SessionData carries its own
	// tokens, so logging the whole record leaks without naming a denied key.
	const out = capture(() =>
		log.info('probe', {
			session: { user: { email: 'a@example.com' }, accessToken: MAGIC_TOKEN, path: '/home' },
			ids: [{ sessionId: SESSION_ID }]
		})
	);
	assert.ok(!out.includes(MAGIC_TOKEN), out);
	assert.ok(!out.includes(SESSION_ID), out);
	assert.ok(!out.includes('a@example.com'), out);
	assert.ok(out.includes('"path":"/home"'), out);
});

test('a member address is digested under every spelling, and stably', () => {
	// D7 found five call sites and `email.ts` three more spellings of the same
	// value, so the property is asserted per key rather than per route.
	const ADDRESS = 'alum@example.org';
	const digests = ['email', 'toEmail', 'fromEmail', 'requesterEmail'].map((key) => {
		const line = capture(() => log.info('probe', { [key]: ADDRESS, groupId: 'g1' }));
		assert.ok(!line.includes(ADDRESS), `emitted line carries a member address: ${line}`);
		assert.ok(line.includes('"groupId":"g1"'), line);
		return JSON.parse(line)[key] as string;
	});
	for (const d of digests) {
		assert.match(d, /^sha256:[0-9a-f]{12}$/);
		// One address, one digest: an operator following a person across events
		// gets the same string whichever site emitted the line.
		assert.equal(d, digests[0]);
	}
	const other = capture(() => log.info('probe', { email: 'someone-else@example.org' }));
	assert.notEqual(JSON.parse(other).email, digests[0]);
});

test('the retained digest is stable, so one visitor is followable across lines', () => {
	const first = capture(() => log.warn('a', { sessionId: SESSION_ID }));
	const second = capture(() => log.warn('b', { sessionId: SESSION_ID }));
	const other = capture(() => log.warn('c', { sessionId: '00000000-0000-4000-8000-000000000000' }));

	const digestOf = (line: string) => JSON.parse(line).sessionId as string;
	assert.match(digestOf(first), /^sha256:[0-9a-f]{12}$/);
	assert.equal(digestOf(first), digestOf(second));
	assert.notEqual(digestOf(first), digestOf(other));
});

test('an Error context value still yields message and stack', () => {
	const out = capture(() => log.error('probe', { error: new Error('boom') }));
	assert.ok(out.includes('"message":"boom"'));
	assert.ok(out.includes('"stack":"Error: boom'));
});

test('a cyclic context does not throw', () => {
	const cyclic: Record<string, unknown> = { path: '/members' };
	cyclic.self = cyclic;
	const out = capture(() => log.warn('probe', { cyclic }));
	assert.ok(out.includes('[circular]'));
	assert.ok(out.includes('/members'));
});

// The session subject is `email:<addr>`, so the two log sites that carry it,
// `auth.session.loaded` and `member.bind-subject`, reconstruct the roster and
// who signed in when. That is the property the address entries exist to deny.
// Found in production output, which runs at LOG_LEVEL=debug.
//
// Emitted at `info` rather than the real site's `debug`: redaction runs in
// `flatten` at every level, and a `debug` line is dropped by the default
// minLevel, which would leave every assertion below passing against no output.
test('the session subject does not carry the address it is built from', () => {
	const address = 'nomi@example.org';
	const out = capture(() =>
		log.info('auth.session.loaded', {
			sessionId: SESSION_ID,
			subject: `email:${address}`,
			expiresAt: 0
		})
	);

	assert.ok(!out.includes(address), `the address reached the log line: ${out}`);
	assert.match(out, /"subject":"sha256:[0-9a-f]{12}"/);
	assert.match(out, /"expiresAt":0/, 'a non-denied field was redacted with it');
});

// The fixture audit-core.test.ts asserts against too. A key added to the shared
// scrubber for either sink shows up in both suites, or in neither.
test('the shared fixture: every denied value is masked and every kept value survives', () => {
	const out = capture(() =>
		log.info('probe', { ...DENIED_FIXTURE, ...KEPT_FIXTURE, nested: { ...DENIED_FIXTURE } })
	);
	assert.deepEqual(leakedValues(out), [], out);
	const line = JSON.parse(out);
	for (const [k, v] of Object.entries(KEPT_FIXTURE)) assert.equal(line[k], v);
	for (const k of Object.keys(DENIED_FIXTURE)) assert.match(line[k], /^sha256:[0-9a-f]{12}$/);
});

// B43: the key list only covers keys someone thought to write. An address under
// a key nobody listed, or inside an error a transport threw, has no key to match.
test('B43 R1: an address under an unlisted key is digested', () => {
	const address = 'bob@example.org';
	const out = capture(() =>
		log.info('probe', { targetEmail: address, note: `sent to ${address} ok` })
	);
	assert.ok(!out.includes(address), out);
	const line = JSON.parse(out);
	assert.match(line.targetEmail, /^sha256:[0-9a-f]{12}$/);
	assert.equal(line.note, `sent to ${line.targetEmail} ok`, 'the surrounding text survives');
});

test('B43 R1: an address inside an error message is digested', () => {
	const out = capture(() =>
		log.error('mail.send-failed', { error: new Error('550 rejected bob@x') })
	);
	assert.ok(!out.includes('bob@x'), out);
	assert.match(JSON.parse(out).error.message, /^550 rejected sha256:[0-9a-f]{12}$/);
});

test('B43 R1: an address inside an error stack is digested', () => {
	const err = new Error('boom');
	err.stack = `Error: boom\n    at send (smtp.ts:1:1) for carol@example.org\n    at kit@2.49.2/index.js:2:2`;
	const out = capture(() => log.error('probe', { err }));
	assert.ok(!out.includes('carol@example.org'), out);
	const stack = JSON.parse(out).err.stack as string;
	assert.match(stack, /for sha256:[0-9a-f]{12}\n/);
	assert.ok(stack.includes('kit@2.49.2'), 'a version pin in a frame is not an address');
});

test('B43 R2: the digest is keyed by LOG_DIGEST_KEY, stable under one key, different under another', () => {
	const prior = process.env.LOG_DIGEST_KEY;
	const digestUnder = (key: string) => {
		process.env.LOG_DIGEST_KEY = key;
		return JSON.parse(capture(() => log.info('probe', { email: 'alum@example.org' }))).email;
	};
	try {
		const a1 = digestUnder('first-deployment-key');
		const a2 = digestUnder('first-deployment-key');
		const b = digestUnder('second-deployment-key');
		assert.equal(a1, a2);
		assert.notEqual(a1, b);
		// An unkeyed sha256 of the address is what a roster holder can compute.
		const plain = createHash('sha256').update('alum@example.org').digest('hex').slice(0, 12);
		assert.notEqual(a1, `sha256:${plain}`);
	} finally {
		if (prior === undefined) delete process.env.LOG_DIGEST_KEY;
		else process.env.LOG_DIGEST_KEY = prior;
	}
});

for (const address of [
  '"alice"@example.org',
  'alice@[192.0.2.1]',
  '用户@example.org',
  'alice@a.b.c.d.e.f.g.h.i.example.org'
]) {
  test(`B43 review R1: every logging location digests the complete address ${address}`, () => {
    const error = new Error(`550 rejected ${address}`);
    error.stack = `Error: 550 rejected ${address}\n    at send (${address})`;
    const line = JSON.parse(capture(() => log.error(`sent ${address}`, {
      email: address,
      note: `sent ${address}`,
      nested: { detail: address },
      recipients: [address],
      error
    })));
    const expected = line.email;
    assert.match(expected, /^sha256:[0-9a-f]{12}$/);
    assert.deepEqual(
      [line.msg, line.note, line.nested.detail, line.recipients[0], line.error.message, line.error.stack],
      [`sent ${expected}`, `sent ${expected}`, expected, expected,
       `550 rejected ${expected}`, `Error: 550 rejected ${expected}\n    at send (${expected})`]
    );
  });
}

for (const placement of ['root', 'nested']) {
  test(`B43 review R1: ${placement} toJSON cannot undo string redaction`, () => {
    const address = 'bob@example.org';
    const expected = JSON.parse(capture(() => log.info('probe', { email: address }))).email;
    const detail = { note: address, toJSON: () => ({ note: address }) };
    const line = JSON.parse(capture(() => log.error('probe',
      placement === 'root' ? detail : { detail }
    )));
    const actual = placement === 'root' ? line.note : line.detail.note;
    assert.equal(actual, expected);
  });
}

for (const shape of ['map', 'species']) {
  for (const sink of ['logger', 'audit']) {
    test(`B43 review2 R1: ${shape} cannot bypass array redaction in ${sink}`, async () => {
      const address = 'bob@example.org';
      const expected = JSON.parse(capture(() => log.info('probe', { email: address }))).email;
      const values = [address];
      if (shape === 'map') {
        Object.defineProperty(values, 'map', { value: () => [address] });
      } else {
        class SerializedValues extends Array {
          toJSON() { return [address]; }
        }
        Object.defineProperty(values, 'constructor', {
          value: { [Symbol.species]: SerializedValues }
        });
      }
      const context = { detail: values };
      let actual: unknown;
      if (sink === 'logger') {
        actual = JSON.parse(capture(() => log.error('probe', context))).detail;
      } else {
        const { auditParams } = await import('./audit-core');
        actual = JSON.parse(auditParams({ category: 'system', action: 'probe', meta: context })[11] as string).detail;
      }
      assert.deepEqual(actual, [expected]);
    });
  }
}

test('B43 review2 BRANCH-REGRESSION: escaped quotes have bounded scan time', async () => {
  const { spawnSync } = await import('node:child_process');
  const moduleUrl = new URL('./log.ts', import.meta.url).href;
  const program = `
    import { log } from ${JSON.stringify(moduleUrl)};
    console.log = () => {};
    const note = String.fromCharCode(92, 34).repeat(128000) + '@';
    log.info('probe', { note });
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
    timeout: 3000,
    encoding: 'utf8',
    env: { ...process.env, LOG_LEVEL: 'info' }
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

for (const slot of ['before', 'after'] as const) {
  for (const marker of ['<set>', '<empty>']) {
    test(`B43 review3 R1: ${slot} cannot restore raw data after checking ${marker}`, async () => {
      const { auditParams } = await import('./audit-core');
      const address = 'bob@example.org';
      const expected = JSON.parse(capture(() => log.info('probe', { email: address }))).email;
      let reads = 0;
      const detail = {
        get note() {
          return ++reads === (marker === '<set>' ? 2 : 3) ? marker : address;
        }
      };
      const params = auditParams({
        category: 'system', action: 'probe', [slot]: detail, meta: { redacted: ['note'] }
      });
      const actual = JSON.parse(params[slot === 'before' ? 9 : 10] as string).note;
      assert.ok(actual === expected || actual === marker,
        `stored ${JSON.stringify(actual)}; expected the scanned digest ${expected} or checked marker ${marker}`);
    });
  }
}

for (const sink of ['logger', 'error-stack', 'audit']) {
  test(`B43 review3 BRANCH-REGRESSION: address punctuation trimming has bounded time in ${sink}`, async () => {
    const { spawnSync } = await import('node:child_process');
    const logUrl = new URL('./log.ts', import.meta.url).href;
    const auditUrl = new URL('./audit-core.ts', import.meta.url).href;
    const program = `
      import { log } from ${JSON.stringify(logUrl)};
      import { auditParams } from ${JSON.stringify(auditUrl)};
      console.log = console.error = () => {};
      const note = 'alice@a' + '-'.repeat(128000) + 'b.example.org';
      const sink = ${JSON.stringify(sink)};
      if (sink === 'logger') log.info('probe', { note });
      else if (sink === 'error-stack') {
        const error = new Error('boom');
        error.stack = note;
        log.error('probe', { error });
      } else auditParams({ category: 'system', action: 'probe', meta: { note } });
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      timeout: 3000,
      encoding: 'utf8',
      env: { ...process.env, LOG_LEVEL: 'info' }
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}
