import assert from 'node:assert/strict';
import { register } from 'node:module';
import { beforeEach, mock, test } from 'node:test';

// Finding 5: the tight per-address send cap is keyed on the caller too, so one
// caller spending it cannot stop another's link. Finding 6: a counter and its
// TTL land in one call, so no dropped connection leaves a key that never
// expires. The second half is also driven against a real Redis when
// REDIS_TEST_URL names one, since only Redis can prove the MULTI holds:
//   docker run --rm -d -p 6390:6379 redis:7.4-alpine
//   REDIS_TEST_URL=redis://127.0.0.1:6390 pnpm test

process.env.LOREM_REDIS_PREFIX = 'b38test';

register(
	'data:text/javascript,' +
		encodeURIComponent(`
  const stubs = {
    '$env/dynamic/private': 'export const env = process.env;',
    '$env/dynamic/public': 'export const env = process.env;',
    '$app/environment': 'export const dev = false; export const browser = false; export const building = false;'
  };
  export async function resolve(specifier, context, next) {
    if (specifier in stubs) return {
      url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
      shortCircuit: true
    };
    return next(specifier, context);
  }`)
);

// Counts and TTLs kept apart, so a key whose TTL never arrived is visible.
const counts = new Map<string, number>();
const ttls = new Map<string, number>();
const redis = {
	// The two-call form the finding describes, with the connection dropping
	// between them. Only a caller that issues them separately ever reaches it.
	incr: async (k: string) => {
		const n = (counts.get(k) ?? 0) + 1;
		counts.set(k, n);
		return n;
	},
	expire: async () => {
		throw new Error('connection dropped');
	},
	incrExpire: async (k: string, seconds: number) => {
		const n = (counts.get(k) ?? 0) + 1;
		counts.set(k, n);
		if (!ttls.has(k)) ttls.set(k, seconds);
		return n;
	}
};
mock.module('$lib/server/redis', { namedExports: { redis } });
mock.module('$lib/server/log', {
	namedExports: { log: { debug() {}, info() {}, warn() {}, error() {} } }
});

const { sendRateLimited } = await import('./magic-link');
const { hashId, rateLimited, rateLimitKey } = await import('./rate-limit');

beforeEach(() => {
	counts.clear();
	ttls.clear();
});

const target = 'admin@example.org';

async function spend(email: string, ip: string, times: number): Promise<boolean[]> {
	const out: boolean[] = [];
	for (let i = 0; i < times; i++) out.push(await sendRateLimited(email, ip));
	return out;
}

test('a caller exhausting the per-address cap does not stop a second IP sending to that address', async () => {
	const first = await spend(target, '198.51.100.1', 6);
	assert.deepEqual(
		first,
		[false, false, false, false, false, true],
		'the sixth send from one IP refuses'
	);
	assert.equal(
		await sendRateLimited(target, '203.0.113.9'),
		false,
		'a second IP still gets its link'
	);
});

test('the all-callers per-address cap still refuses past its limit', async () => {
	// Four callers each spend their full per-caller allowance: 20 sends, the cap.
	for (const ip of ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4']) {
		assert.deepEqual(await spend(target, ip, 5), [false, false, false, false, false]);
	}
	assert.equal(
		await sendRateLimited(target, '192.0.2.5'),
		true,
		'the 21st send, from a fresh IP, refuses'
	);
	assert.equal(
		await sendRateLimited('other@example.org', '192.0.2.5'),
		false,
		'another address is unaffected'
	);
});

test('the key rateLimited creates has a TTL, set by the call that created it', async () => {
	const key = rateLimitKey('b38-rl', 'fresh');
	assert.equal(await rateLimited(key, 5, 900), false);
	assert.equal(counts.get(key), 1);
	assert.equal(ttls.get(key), 900);
});

test('R1/R4: rejected attempts cannot spend another caller’s address allowance', async () => {
    const attempts = await spend(target, '198.51.100.1', 40);
    assert.equal(attempts.filter((limited) => !limited).length, 5);
    assert.equal(
        await sendRateLimited(target, '203.0.113.9'),
        false,
        'a second IP must still receive its link after the first IP keeps retrying'
    );
});

test('R1/R4: concurrent rejected attempts cannot spend another caller’s allowance', async () => {
    const attempts = await Promise.all(
        Array.from({ length: 40 }, () => sendRateLimited(target, '198.51.100.1'))
    );
    assert.equal(attempts.filter((limited) => !limited).length, 5);
    assert.equal(await sendRateLimited(target, '203.0.113.9'), false);
});

test('R5: documented caps leave another caller able to request a link', async () => {
    const { readFile } = await import('node:fs/promises');
    const docs = await readFile('docs/features.md', 'utf8');
    const limits = docs.split('\n').find((line) => line.startsWith('- **Send limits**'));
    assert.ok(limits, 'the sign-in documentation must describe send limits');
    assert.match(limits, /5 per address per caller IP/);
    assert.match(limits, /20 per address across all callers/);
    assert.match(limits, /15-minute window/);
    assert.match(limits, /same "check your email" answer/);
    assert.match(limits, /no mail arrives/);
    await spend(target, '198.51.100.1', 40);
    assert.equal(
        await sendRateLimited(target, '203.0.113.9'),
        false,
        'the documented caller isolation must hold after refused retries'
    );
});

test('an attempt the per-IP cap refuses spends no per-address allowance', async () => {
	// One IP spends its whole per-IP cap on other addresses, then keeps trying
	// the target: none of those refused attempts may reach the shared counter.
	for (let i = 0; i < 4; i++) await spend(`filler${i}@example.org`, '198.51.100.7', 5);
	assert.deepEqual(await spend(target, '198.51.100.7', 5), [true, true, true, true, true]);
	assert.equal(counts.get(rateLimitKey('magic-rl:e', hashId(target))), undefined);
});

const live = process.env.REDIS_TEST_URL;
test(
	'against a real Redis, every key rateLimited touches carries a TTL',
	{ skip: live ? false : 'REDIS_TEST_URL unset' },
	async () => {
		const { createClient } = await import('redis');
		// The backend's own client would hold its socket open and keep this file
		// from exiting, so it is captured on the way out and closed below.
		const opened: Array<ReturnType<typeof createClient>> = [];
		mock.module('redis', {
			namedExports: {
				createClient: (opts: Parameters<typeof createClient>[0]) => {
					const c = createClient(opts);
					opened.push(c);
					return c;
				}
			}
		});
		const probe = createClient({ url: live });
		await probe.connect();
		try {
			const fresh = `b38live:fresh:${process.pid}`;
			const orphan = `b38live:orphan:${process.pid}`;
			await probe.del([fresh, orphan]);
			// The state the finding leaves behind: a counter with no TTL.
			await probe.set(orphan, '3');

			process.env.REDIS_URL = live;
			const { redis: real } = await import(`./redis?live=${Date.now()}`);

			assert.equal(await real.incrExpire(fresh, 900), 1);
			const freshTtl = await probe.ttl(fresh);
			assert.ok(freshTtl > 0 && freshTtl <= 900, `fresh key TTL ${freshTtl}`);

			assert.equal(await real.incrExpire(fresh, 900), 2);
			assert.ok((await probe.ttl(fresh)) <= freshTtl, 'a later call does not extend the window');

			assert.equal(await real.incrExpire(orphan, 900), 4);
			const orphanTtl = await probe.ttl(orphan);
			assert.ok(orphanTtl > 0 && orphanTtl <= 900, `orphaned key TTL ${orphanTtl}`);

			await probe.del([fresh, orphan]);
		} finally {
			await Promise.all([probe, ...opened].map((c) => c.quit()));
		}
	}
);
