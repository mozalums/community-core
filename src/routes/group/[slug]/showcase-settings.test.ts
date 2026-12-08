import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { EVERY_ROLE_FIELDS, fieldSchemaWith } from '$lib/server/field-schema-fake';

// F4: the two pages that render the showcase read the group's settings before
// they read the roster. Runs on the every-role field set, which declares a
// public-profile field, so an enabled showcase does query: the disabled cases
// below would pass vacuously on the default skin, which has nobody to show.
mock.module('$lib/server/field-schema', { namedExports: fieldSchemaWith(EVERY_ROLE_FIELDS) });

const GROUP = {
	id: 'a7c1e4f2-5b3d-4a80-9c6e-2f8b1d3e0a44',
	slug: 'example',
	name: 'Example Community',
	landingMd: null as string | null,
	status: 'active',
	showcaseEnabled: true,
	showcaseMax: null as number | null,
	showcaseRandom: false
};
let group = { ...GROUP };

const ROWS = [
	{
		id: '11111111-1111-4111-8111-111111111111',
		name: 'Ada',
		email: 'ada@example.org',
		public_id: null
	},
	{
		id: '22222222-2222-4222-8222-222222222222',
		name: 'Bo',
		email: 'bo@example.org',
		public_id: 'p-2'
	}
];

type Call = { text: string; values: unknown[] };
let showcaseQueries: Call[] = [];
let ensured: string[][] = [];
let usernameCalls = 0;

mock.module('$lib/server/groups', { namedExports: { getGroupBySlug: async () => group } });
mock.module('$lib/server/postgres', {
	namedExports: {
		query: async (text: string, values: unknown[] = []) => {
			if (/LEFT JOIN member_avatar/.test(text)) {
				showcaseQueries.push({ text, values });
				return { rows: ROWS, rowCount: ROWS.length };
			}
			return { rows: [{ n: 2 }], rowCount: 1 };
		},
		withTransaction: async () => assert.fail('the landing loads write nothing')
	}
});
mock.module('$lib/server/avatars', {
	namedExports: {
		emailMd5: (e: string) => e,
		ensureAvatarRows: async (emails: string[]) => {
			ensured.push(emails);
			return new Map<string, string>();
		}
	}
});
mock.module('$lib/server/usernames', {
	namedExports: {
		usernamesFor: async () => {
			usernameCalls += 1;
			return {};
		}
	}
});

const landing = (await import('./+page.server')).load;
const home = (await import('./home/+page.server')).load;

beforeEach(() => {
	group = { ...GROUP };
	showcaseQueries = [];
	ensured = [];
	usernameCalls = 0;
});

type Data = { publicMembers: unknown[]; profileRefs?: unknown };

async function loadLanding() {
	const headers: Record<string, string> = {};
	const data = (await landing({
		parent: async () => ({ member: null, isGroupAdmin: false }),
		params: { slug: 'example' },
		url: new URL('https://www.example.org/'),
		setHeaders: (h: Record<string, string>) => Object.assign(headers, h)
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
	} as any)) as Data;
	return { data, headers };
}

async function loadHome() {
	return (await home({
		parent: async () => ({ member: { id: 'm' }, isGroupAdmin: false }),
		locals: { user: { email: 'a@example.org', subject: 'email:a@example.org' } },
		params: { slug: 'example' },
		url: new URL('https://www.example.org/home')
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
	} as any)) as Data;
}

test('F4.3: a disabled showcase is empty on / and runs no member query and no avatar write', async () => {
	group.showcaseEnabled = false;
	const { data } = await loadLanding();
	assert.deepEqual(data.publicMembers, []);
	assert.equal(showcaseQueries.length, 0, 'listPublicMembers ran with the showcase off');
	assert.equal(ensured.length, 0, 'ensureAvatarRows ran with the showcase off');
});

test('F4.3: a disabled showcase is empty on /home and calls neither the roster nor usernamesFor', async () => {
	group.showcaseEnabled = false;
	const data = await loadHome();
	assert.deepEqual(data.publicMembers, []);
	assert.equal(showcaseQueries.length, 0, 'listPublicMembers ran with the showcase off');
	assert.equal(ensured.length, 0, 'ensureAvatarRows ran with the showcase off');
	assert.equal(usernameCalls, 0, 'usernamesFor ran with the showcase off');
});

test('F4.3: an enabled showcase passes the limit and the order through on / and /home', async () => {
	group.showcaseMax = 7;
	await loadLanding();
	await loadHome();
	assert.equal(showcaseQueries.length, 2);
	for (const q of showcaseQueries) {
		assert.equal(q.values[2], 7, 'the limit never reached the query');
		assert.match(q.text, /ORDER BY lower\(m\.name\) NULLS LAST, lower\(m\.email\)/);
	}
	assert.equal(usernameCalls, 1);

	showcaseQueries = [];
	group.showcaseRandom = true;
	await loadLanding();
	await loadHome();
	for (const q of showcaseQueries) assert.match(q.text, /ORDER BY random\(\)/);
});

test('F4.3: the defaults read every opted-in member by name, as before the settings existed', async () => {
	const { data } = await loadLanding();
	assert.equal(showcaseQueries.length, 1);
	assert.equal(showcaseQueries[0].values[2], null, 'the default is not unlimited');
	assert.match(showcaseQueries[0].text, /ORDER BY lower\(m\.name\) NULLS LAST, lower\(m\.email\)/);
	assert.deepEqual(
		data.publicMembers,
		ROWS.map((r) => ({ id: r.id, name: r.name, avatarId: r.public_id }))
	);
});

test('F4.6: with random on the public landing carries private, no-store', async () => {
	group.showcaseRandom = true;
	const { headers } = await loadLanding();
	assert.equal(headers['cache-control'], 'private, no-store');
});

test('F4.6: with random off the public landing sets no cache-control, as before', async () => {
	const { headers } = await loadLanding();
	assert.deepEqual(headers, {});
});

test('F4 invariant: no setting adds a field to what a guest receives', async () => {
	for (const random of [false, true]) {
		for (const max of [null, 1, 500]) {
			group = { ...GROUP, showcaseRandom: random, showcaseMax: max };
			const { data } = await loadLanding();
			for (const m of data.publicMembers as Record<string, unknown>[]) {
				assert.deepEqual(Object.keys(m).sort(), ['avatarId', 'id', 'name']);
			}
		}
	}
});

test('R6: random mode stays private while the showcase is disabled', async () => {
	group.showcaseEnabled = false;
	group.showcaseRandom = true;
	const { data, headers } = await loadLanding();
	assert.deepEqual(data.publicMembers, []);
	assert.equal(showcaseQueries.length, 0);
	assert.equal(ensured.length, 0);
	assert.equal(headers['cache-control'], 'private, no-store');
});
