import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, before, beforeEach, mock, test } from 'node:test';
import pg from 'pg';

// The GitHub link's columns, index and statements against a real Postgres:
// migration 24, link and disconnect, the one-member-per-group rule, a purge,
// and the roster export and import.
//
//   AUDIT_TEST_DATABASE_URL=postgres://… pnpm test
const url = process.env.AUDIT_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'AUDIT_TEST_DATABASE_URL unset' };
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;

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

mock.module('$lib/server/postgres', {
	namedExports: {
		pgPool: () => pool,
		query: (text: string, values?: unknown[]) => pool!.query(text, values),
		withTransaction: async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
			const client = await pool!.connect();
			try {
				await client.query('BEGIN');
				const out = await fn(client);
				await client.query('COMMIT');
				return out;
			} catch (e) {
				await client.query('ROLLBACK');
				throw e;
			} finally {
				client.release();
			}
		}
	}
});
mock.module('$lib/server/redis', { namedExports: { redis: {} } });

const { migrate } = await import('./migrations');
const { linkGithub, readGithubLogin, unlinkGithub } = await import('./github-link-store');
const { hardPurgeMember } = await import('./member-write');
const { loadExportMembers, memberCsv } = await import('./member-export');
const { applyImportPlan, previewImport } = await import('./member-import');

const ACTOR = { actorSubject: 'email:ada@example.org', actorEmail: 'ada@example.org' };
const ADA = { subject: 'email:ada@example.org', email: 'ada@example.org' };
const BOB = { subject: 'email:bob@example.org', email: 'bob@example.org' };
let group = { id: '', slug: 'github-link-test' };
let other = { id: '', slug: 'github-link-other' };
let ada = '';
let bob = '';

async function groupNamed(slug: string) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO "group" (slug, name) VALUES ($1, $1)
		 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
		[slug]
	);
	return { id: rows[0].id, slug };
}

async function memberIn(groupId: string, email: string) {
	const { rows } = await pool!.query<{ id: string }>(
		`INSERT INTO member (group_id, email, name, data) VALUES ($1, $2, 'x', '{"name":"x"}') RETURNING id`,
		[groupId, email]
	);
	return rows[0].id;
}

const columns = async (id: string) =>
	(
		await pool!.query(
			`SELECT github_user_id::text AS github_user_id, github_login FROM member WHERE id = $1`,
			[id]
		)
	).rows[0];

before(async () => {
	if (!pool) return;
	await migrate(pool);
	group = await groupNamed(group.slug);
	other = await groupNamed(other.slug);
});

beforeEach(async () => {
	if (!pool) return;
	for (const g of [group, other]) {
		await pool.query('DELETE FROM member WHERE group_id = $1', [g.id]);
		await pool.query('DELETE FROM member_import_plan WHERE group_id = $1', [g.id]);
		await pool.query('DELETE FROM audit_event WHERE group_id = $1', [g.id]);
	}
	ada = await memberIn(group.id, 'ada@example.org');
	bob = await memberIn(group.id, 'bob@example.org');
});

after(async () => {
	await pool?.end();
});

test(
	'pg R2: migration 24 adds two nullable columns and a per-group unique index on the id',
	opts,
	async () => {
		const { rows } = await pool!.query(
			`SELECT column_name, data_type, is_nullable FROM information_schema.columns
		  WHERE table_name = 'member' AND column_name LIKE 'github_%' ORDER BY column_name`
		);
		assert.deepEqual(rows, [
			{ column_name: 'github_login', data_type: 'text', is_nullable: 'YES' },
			{ column_name: 'github_user_id', data_type: 'bigint', is_nullable: 'YES' }
		]);
		const { rows: idx } = await pool!.query<{ def: string }>(
			`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'member_group_github_user_idx'`
		);
		assert.match(
			idx[0].def,
			/UNIQUE INDEX .* ON public\.member USING btree \(group_id, github_user_id\) WHERE \(github_user_id IS NOT NULL\)/
		);

		const set = (id: string, gh: number | null) =>
			pool!.query(`UPDATE member SET github_user_id = $2 WHERE id = $1`, [id, gh]);
		await set(ada, 9007199254740991);
		await assert.rejects(set(bob, 9007199254740991), { code: '23505' });
		await set(await memberIn(other.id, 'ada@example.org'), 9007199254740991);
		await set(bob, null);
		await memberIn(group.id, 'carol@example.org');
	}
);

test(
	'pg R4 R5: link stores id and login, a second member is refused the same account, disconnect clears both',
	opts,
	async () => {
		const account = { id: '583231', login: 'OctoCat' };
		assert.equal(await linkGithub({ group, memberId: ada, owner: ADA, account, actor: ACTOR }), 'linked');
		assert.deepEqual(await columns(ada), { github_user_id: '583231', github_login: 'OctoCat' });
		assert.equal(await readGithubLogin(ada), 'OctoCat');

		assert.equal(await linkGithub({ group, memberId: bob, owner: BOB, account, actor: ACTOR }), 'taken');
		assert.deepEqual(await columns(bob), { github_user_id: null, github_login: null });

		assert.equal(await unlinkGithub({ group, memberId: ada, owner: ADA, actor: ACTOR }), true);
		assert.deepEqual(await columns(ada), { github_user_id: null, github_login: null });
		assert.equal(await readGithubLogin(ada), null);
		assert.equal(await unlinkGithub({ group, memberId: ada, owner: ADA, actor: ACTOR }), false);

		const { rows } = await pool!.query(
			`SELECT action, before, after, meta FROM audit_event WHERE group_id = $1 ORDER BY id`,
			[group.id]
		);
		assert.deepEqual(rows, [
			{
				action: 'member.github-connected',
				before: null,
				after: { githubLogin: 'OctoCat' },
				meta: {}
			},
			{
				action: 'member.github-disconnected',
				before: { githubLogin: 'OctoCat' },
				after: null,
				meta: {}
			}
		]);
	}
);

test(
	'pg R4 R5: link and disconnect decide ownership on the locked row, so a moved or removed row refuses and changes nothing',
	opts,
	async () => {
		await linkGithub({ group, memberId: ada, owner: ADA, account: { id: '5', login: 'kept' }, actor: ACTOR });
		await pool!.query('DELETE FROM audit_event WHERE group_id = $1', [group.id]);
		await pool!.query(
			`UPDATE member SET email = 'moved@example.org', ident_subject = 'email:moved@example.org' WHERE id = $1`,
			[ada]
		);
		const account = { id: '6', login: 'stale' };
		assert.equal(await linkGithub({ group, memberId: ada, owner: ADA, account, actor: ACTOR }), 'not-yours');
		assert.equal(await unlinkGithub({ group, memberId: ada, owner: ADA, actor: ACTOR }), 'not-yours');
		assert.deepEqual(await columns(ada), { github_user_id: '5', github_login: 'kept' });

		await pool!.query(`UPDATE member SET status = 'removed' WHERE id = $1`, [bob]);
		assert.equal(await linkGithub({ group, memberId: bob, owner: BOB, account, actor: ACTOR }), 'not-yours');
		assert.deepEqual(await columns(bob), { github_user_id: null, github_login: null });

		const { rows } = await pool!.query(
			`SELECT count(*)::int AS n FROM audit_event WHERE group_id = $1`,
			[group.id]
		);
		assert.equal(rows[0].n, 0);
	}
);

test('pg R4: two members finishing with one account at once leave one link', opts, async () => {
	const account = { id: '77', login: 'race' };
	const outcomes = await Promise.all([
		linkGithub({ group, memberId: ada, owner: ADA, account, actor: ACTOR }),
		linkGithub({ group, memberId: bob, owner: BOB, account, actor: ACTOR })
	]);
	assert.deepEqual(outcomes.sort(), ['linked', 'taken']);
	const { rows } = await pool!.query(
		`SELECT count(*)::int AS n FROM member WHERE group_id = $1 AND github_user_id = 77`,
		[group.id]
	);
	assert.equal(rows[0].n, 1);
});

test('pg R7: a purge leaves no GitHub link behind', opts, async () => {
	await linkGithub({ group, memberId: ada, owner: ADA, account: { id: '4242', login: 'gone' }, actor: ACTOR });
	assert.equal(await hardPurgeMember(group, ada, ACTOR), true);
	const { rows } = await pool!.query(
		`SELECT count(*)::int AS n FROM member WHERE github_user_id = 4242 OR github_login = 'gone'`
	);
	assert.equal(rows[0].n, 0);
	assert.equal(
		await linkGithub({
			group,
			memberId: bob,
			owner: BOB,
			account: { id: '4242', login: 'gone' },
			actor: ACTOR
		}),
		'linked',
		'the purged member still held the account'
	);
});

async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool!.connect();
	try {
		await c.query('BEGIN');
		const out = await fn(c);
		await c.query('COMMIT');
		return out;
	} catch (e) {
		await c.query('ROLLBACK').catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

test(
	'pg R7: the export carries github_login and the import never sets either column',
	opts,
	async () => {
		await linkGithub({ group, memberId: ada, owner: ADA, account: { id: '1', login: 'ada-gh' }, actor: ACTOR });
		const variant = { includePrivate: true, includeRemoved: true };
		const csv = memberCsv(await loadExportMembers(pool!, group.id, variant), variant);
		assert.match(csv, /GitHub \(linked\)/);
		assert.match(csv, /ada-gh/);

		// The same file with every login rewritten, and raw column names appended.
		const edited = csv
			.replace('ada-gh', 'someone-else')
			.replace(/^(.*)\r?\n/, '$1,github_user_id,github_login\r\n')
			.split(/\r?\n/)
			.map((line, i) => (i === 0 || !line ? line : `${line},999,bob-claims`))
			.join('\r\n');
		const preview = await tx((c) =>
			previewImport(c as never, group, ACTOR, { text: edited, mode: 'replace', confirmPercent: 10 })
		);
		assert.ok(preview.ok && preview.planId, JSON.stringify(preview));
		const out = await tx((c) =>
			applyImportPlan(
				c as never,
				group,
				ACTOR,
				{ planId: preview.planId!, digest: preview.digest, typed: null, confirmPercent: 10 },
				{ recordPrivateValues: false }
			)
		);
		assert.ok(out.ok, JSON.stringify(out));
		assert.deepEqual(await columns(ada), { github_user_id: '1', github_login: 'ada-gh' });
		assert.deepEqual(await columns(bob), { github_user_id: null, github_login: null });
	}
);
