import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { parse } from 'yaml';

// E58: the files and settings a public core and a site's repository rely on
// that the code itself cannot enforce.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const STARTER = 'skin-repository';
const noStarter = !existsSync(join(ROOT, STARTER)) && `this tree carries no ${STARTER}/`;

const scratch: string[] = [];
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Update = {
	'package-ecosystem': string;
	directory: string;
	schedule: { interval: string };
	groups?: Record<string, { 'update-types'?: string[] }>;
};
const updates = (path: string): Update[] =>
	(parse(read(path)) as { version: number; updates: Update[] }).updates;

// ---------------------------------------------------------------------------
// 5: dependabot.yml, SECURITY.md, and the export carrying them
// ---------------------------------------------------------------------------

test('E58 R5: core updates npm and github-actions weekly, minor and patch bumps grouped', () => {
	assert.equal((parse(read('.github/dependabot.yml')) as { version: number }).version, 2);
	const all = updates('.github/dependabot.yml');
	assert.deepEqual(all.map((u) => u['package-ecosystem']).sort(), ['github-actions', 'npm']);
	for (const u of all) {
		const name = u['package-ecosystem'];
		assert.equal(u.directory, '/', name);
		assert.equal(u.schedule.interval, 'weekly', name);
		const groups = Object.values(u.groups ?? {});
		assert.equal(groups.length, 1, `${name} has no single group`);
		assert.deepEqual([...(groups[0]['update-types'] ?? [])].sort(), ['minor', 'patch'], name);
	}
});

test(
	"E58 R5: the skin repository's starter updates github-actions and gitsubmodule weekly",
	{ skip: noStarter },
	() => {
		const all = updates(`${STARTER}/.github/dependabot.yml`);
		assert.deepEqual(all.map((u) => u['package-ecosystem']).sort(), [
			'github-actions',
			'gitsubmodule'
		]);
		for (const u of all) assert.equal(u.schedule.interval, 'weekly', u['package-ecosystem']);
	}
);

test("E58 R5: SECURITY.md sends reports to private vulnerability reporting, states scope, and sends a site's deployment to that site", () => {
	const doc = read('SECURITY.md');
	assert.match(doc, /^## Reporting a vulnerability$/m);
	assert.match(doc, /\*\*Security\*\* tab: choose \*\*Report a vulnerability\*\*/);
	assert.match(doc, /Do not open a public issue/);
	assert.match(doc, /^## Scope$/m);
	for (const path of ['src/', 'scripts/', 'deploy/', '.github/workflows/', 'skin/default/'])
		assert.ok(doc.includes(`\`${path}\``), `scope leaves out ${path}`);
	assert.match(doc, /^## A site's own deployment$/m);
	assert.match(doc, /goes to that site's maintainers/);
});

// The working tree as a commit, through a scratch index, so the export covers
// the files as they stand rather than the last commit. No ref moves.
function workingTreeCommit(): string {
	const dir = mkdtempSync(join(tmpdir(), 'e58-'));
	scratch.push(dir);
	const env = {
		...process.env,
		GIT_INDEX_FILE: join(dir, 'index'),
		GIT_AUTHOR_NAME: 'Test',
		GIT_AUTHOR_EMAIL: 'test@example.org',
		GIT_COMMITTER_NAME: 'Test',
		GIT_COMMITTER_EMAIL: 'test@example.org'
	};
	const run = (...args: string[]) =>
		execFileSync('git', args, { cwd: ROOT, env, encoding: 'utf8' }).trim();
	run('read-tree', 'HEAD');
	run('add', '-A');
	return run('commit-tree', run('write-tree'), '-p', 'HEAD', '-m', 'e58 export test');
}

const unsplit = (() => {
	const r = spawnSync('git', ['ls-tree', '-d', '--name-only', 'HEAD', 'skin/'], {
		cwd: ROOT,
		encoding: 'utf8'
	});
	return r.status === 0 && r.stdout.split('\n').some((d) => d && d !== 'skin/default');
})();

test(
	'E58 R5: the export carries dependabot.yml and SECURITY.md into core byte for byte, and the starter dependabot.yml into the skin',
	{
		skip:
			(!unsplit || noStarter) && 'this tree has been split: no community skin is committed in it'
	},
	() => {
		const parent = mkdtempSync(join(tmpdir(), 'e58-'));
		scratch.push(parent);
		const out = join(parent, 'split');
		const r = spawnSync('bash', [join(ROOT, 'scripts/split-export.sh'), out, workingTreeCommit()], {
			cwd: ROOT,
			encoding: 'utf8'
		});
		assert.equal(r.status, 0, r.stderr);
		for (const path of ['.github/dependabot.yml', 'SECURITY.md'])
			assert.equal(readFileSync(join(out, 'core', path), 'utf8'), read(path), path);
		assert.equal(
			readFileSync(join(out, 'skin/.github/dependabot.yml'), 'utf8'),
			read(`${STARTER}/.github/dependabot.yml`)
		);
	}
);

// ---------------------------------------------------------------------------
// 7: no privileged trigger in either repository's workflows
// ---------------------------------------------------------------------------

// Both run in the base repository's context with its secrets, so checking out
// the pull request's head under either runs its code with them. Telling a safe
// use from an unsafe one means reading every step's ref, which no pattern does
// reliably, so neither trigger is allowed at all.
const PRIVILEGED = ['pull_request_target', 'workflow_run'];

/** The privileged triggers a workflow's `on:` names, in any of its three forms. */
function privilegedTriggers(text: string): string[] {
	const on = (parse(text) as Record<string, unknown> | null)?.on;
	const events =
		typeof on === 'string'
			? [on]
			: Array.isArray(on)
				? on.map(String)
				: on && typeof on === 'object'
					? Object.keys(on)
					: [];
	return events.filter((e) => PRIVILEGED.includes(e));
}

test('E58 R7: the trigger check finds pull_request_target and workflow_run however `on:` is written', () => {
	assert.deepEqual(privilegedTriggers('on: pull_request_target\njobs: {}\n'), [
		'pull_request_target'
	]);
	assert.deepEqual(privilegedTriggers('on: [push, workflow_run]\njobs: {}\n'), ['workflow_run']);
	assert.deepEqual(
		privilegedTriggers(
			'on:\n  workflow_run:\n    workflows: [CI]\n  pull_request_target:\n    types: [opened]\njobs: {}\n'
		),
		['workflow_run', 'pull_request_target']
	);
	assert.deepEqual(privilegedTriggers('on:\n  pull_request:\n  push:\njobs: {}\n'), []);
});

const workflowDirs = ['.github/workflows', `${STARTER}/.github/workflows`].filter((d) =>
	existsSync(join(ROOT, d))
);

test("E58 R7: no workflow in core or in the skin repository's starter runs on pull_request_target or workflow_run", () => {
	const files = workflowDirs.flatMap((d) =>
		readdirSync(join(ROOT, d))
			.filter((f) => /\.ya?ml$/.test(f))
			.map((f) => `${d}/${f}`)
	);
	assert.ok(files.includes('.github/workflows/ci.yml'), 'found no workflows to check');
	for (const file of files)
		assert.deepEqual(privilegedTriggers(read(file)), [], `${file} runs on a privileged trigger`);
});

// ---------------------------------------------------------------------------
// 8: every setting listed with the command that reads it back
// ---------------------------------------------------------------------------

const doc = read('docs/skin-repository.md');
const section = (heading: string) => {
	const start = doc.indexOf(`\n## ${heading}\n`);
	assert.ok(start >= 0, `docs/skin-repository.md has no "${heading}" section`);
	const end = doc.indexOf('\n## ', start + 1);
	return doc.slice(start, end < 0 ? undefined : end);
};

test('E58 R8: "Organization settings" lists each org and site setting with the command that reads it back', () => {
	const org = section('Organization settings');
	const settings: [string, string, string[]][] = [
		['2FA', 'gh api orgs/<org> --jq .two_factor_requirement_enabled', ['`true`']],
		[
			'token and approvals',
			'gh api orgs/<org>/actions/permissions/workflow',
			['"default_workflow_permissions": "read"', '"can_approve_pull_request_reviews": false']
		],
		[
			'fork approval',
			'gh api orgs/<org>/actions/permissions/fork-pr-contributor-approval',
			['"approval_policy": "all_external_contributors"']
		],
		[
			'allowed actions',
			'gh api orgs/<org>/actions/permissions`',
			['"allowed_actions": "selected"', '"sha_pinning_required": true']
		],
		[
			'selected actions',
			'gh api orgs/<org>/actions/permissions/selected-actions',
			['"github_owned_allowed": true', '"verified_allowed": false', '"patterns_allowed": [']
		],
		[
			'privileged triggers',
			"grep -rnE 'pull_request_target|workflow_run' .github/workflows",
			['src/e58-public-repo-safeguards.test.ts']
		],
		['base permission', 'gh api orgs/<org> --jq .default_repository_permission', ['`read`']],
		[
			'site collaborators',
			'gh api repos/<org>/<site>/collaborators',
			['`read` beside everyone else', 'logins in `MAINTAINERS`']
		],
		['forking', 'gh api orgs/<org> --jq .members_can_fork_private_repositories', ['`true`']],
		['site alerts', 'gh api repos/<org>/<site>/vulnerability-alerts', ['`404`']]
	];
	for (const [name, command, expected] of settings) {
		const at = org.indexOf(command);
		assert.ok(at >= 0, `${name}: no \`${command}\``);
		const line = org.slice(org.lastIndexOf('\n', at), org.indexOf('\n', at));
		for (const value of expected) assert.ok(line.includes(value), `${name}: no ${value}`);
	}
});

test('E58 R8: the allowed-actions pattern list is exactly the third-party actions the workflows use', () => {
	const owners = new Set(['actions', 'github']);
	const used = new Set<string>();
	for (const d of workflowDirs)
		for (const f of readdirSync(join(ROOT, d)).filter((n) => /\.ya?ml$/.test(n)))
			for (const [, action] of read(`${d}/${f}`).matchAll(/uses:\s*([^@\s]+)@/g))
				if (!owners.has(action.split('/')[0])) used.add(`${action}@*`);
	const listed = section('Organization settings').match(/"patterns_allowed": (\[[^\]]*\])/)?.[1];
	assert.ok(listed, 'no patterns_allowed value');
	assert.deepEqual((JSON.parse(listed) as string[]).sort(), [...used].sort());
});

test('E58 R8: "Core\'s own repository" lists the tag rulesets and each security setting with the command that reads it back', () => {
	const core = section("Core's own repository");
	assert.ok(core.includes('gh api repos/<org>/<core>/rulesets`'), 'no ruleset listing command');
	assert.ok(
		core.includes('Every ruleset on this page must print `"enforcement": "active"`'),
		'rulesets: the audit does not require active enforcement'
	);
	const create = core.match(/^- \*\*`tags: create`\*\*[^\n]*/m)?.[0] ?? '';
	for (const value of [
		'`refs/tags/v*`',
		'"enforcement": "active"',
		'"Restrict creations"',
		'a rule of type `creation`',
		'"actor_type": "RepositoryRole"',
		'"actor_id": 5'
	])
		assert.ok(create.includes(value), `tags: create: no ${value}`);
	const fixed = core.match(/^- \*\*`tags: fixed`\*\*[^\n]*/m)?.[0] ?? '';
	for (const value of [
		'"enforcement": "active"',
		'"Restrict updates"',
		'"Restrict deletions"',
		'nobody may bypass it',
		'rules of type `update` and `deletion`',
		'"bypass_actors": []'
	])
		assert.ok(fixed.includes(value), `tags: fixed: no ${value}`);

	const settings: [string, string, string[]][] = [
		[
			'secret scanning',
			'gh api repos/<org>/<core> --jq .security_and_analysis',
			['`secret_scanning_push_protection`']
		],
		['Dependabot alerts', 'gh api repos/<org>/<core>/vulnerability-alerts', ['`404`']],
		[
			'Dependabot security updates',
			'gh api repos/<org>/<core>/automated-security-fixes',
			['"enabled": true', '"paused": false']
		],
		[
			'CodeQL',
			'gh api repos/<org>/<core>/code-scanning/default-setup',
			['"state": "configured"', '"javascript-typescript"', '"actions"', "X-GitHub-Api-Version: 2026-03-10"]
		],
		[
			'private vulnerability reporting',
			'gh api repos/<org>/<core>/private-vulnerability-reporting',
			['"enabled": true', '`SECURITY.md`']
		]
	];
	for (const [name, command, expected] of settings) {
		const at = core.indexOf(command);
		assert.ok(at >= 0, `${name}: no \`${command}\``);
		const line = core.slice(core.lastIndexOf('\n', at), core.indexOf('\n', at));
		for (const value of expected) assert.ok(line.includes(value), `${name}: no ${value}`);
	}
	assert.ok(core.includes('`.github/dependabot.yml`'), 'core section does not name dependabot.yml');
});

test('E58 R8 review: the action audit excludes other verified creators', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const org = doc.split('\n## Organization settings\n')[1]?.split('\n## ')[0] ?? '';
  assert.match(org, /"verified_allowed"\s*:\s*false/,
    'the selected-actions read-back must require verified_allowed: false');
});

test('E58 R8 review: both release-tag audits require active enforcement', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  for (const name of ['tags: create', 'tags: fixed']) {
    const row = doc.split('\n').find((line) => line.startsWith('- **`' + name + '`**')) ?? '';
    assert.match(row, /"enforcement"\s*:\s*"active"/,
      name + ' must read back enforcement: active; disabled rules protect nothing');
  }
});

test('E58 R8 review: the CodeQL read-back pins the API version of its language enum', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const row = doc.split('\n').find((line) => line.startsWith('- **CodeQL default setup**')) ?? '';
  const command = row.match(/`(gh api [^`]*code-scanning\/default-setup[^`]*)`/)?.[1] ?? '';
  assert.match(command, /X-GitHub-Api-Version:\s*2026-03-10/,
    'javascript-typescript is the 2026-03-10 response; the command must select that version');
});

test('E58 R8 review: both release-tag audits require an empty exclusion set', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const missing = ['tags: create', 'tags: fixed'].filter((name) => {
    const row = doc.split('\n').find((line) => line.startsWith('- **`' + name + '`**')) ?? '';
    return !/"exclude"\s*:\s*\[\s*\]/.test(row);
  });
  assert.deepEqual(missing, [],
    'release-tag audits must require conditions.ref_name.exclude: []; exclusions override the include pattern');
});

test('E58 R8 review: private-site forking audits both the organization and repository switches', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const org = doc.split('\n## Organization settings\n')[1]?.split('\n## ')[0] ?? '';
  const commands = [
    'gh api orgs/<org> --jq .members_can_fork_private_repositories',
    'gh api repos/<org>/<site> --jq .allow_forking'
  ];
  const missing = commands.filter((command) => {
    const row = org.split('\n').find((line) => line.includes('`' + command + '`')) ?? '';
    return !row.includes('`true`');
  });
  assert.deepEqual(missing, [],
    'private-site forking requires both switches to read true; organization permission alone does not enable repository forks');
});

test('E58 R8: fork pull request workflows on the private site are audited at the organization and repository levels', () => {
	const lines = section('Organization settings').split('\n');
	const expected = [
		'"run_workflows_from_fork_pull_requests": true',
		'"send_write_tokens_to_workflows": false',
		'"send_secrets_and_variables": false'
	];
	const unaudited = [
		'gh api orgs/<org>/actions/permissions/fork-pr-workflows-private-repos',
		'gh api repos/<org>/<site>/actions/permissions/fork-pr-workflows-private-repos'
	].filter((command) => {
		const row = lines.find((line) => line.includes('`' + command + '`')) ?? '';
		return !expected.every((value) => row.includes(value));
	});
	assert.deepEqual(unaudited, [],
		'the organization setting only permits fork workflows; each level must read back enabled, without write tokens or secrets');
});

test('E58 R8 review: public fork approval audits the core repository override as well as the organization', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const commands = [
    'gh api orgs/<org>/actions/permissions/fork-pr-contributor-approval',
    'gh api repos/<org>/<core>/actions/permissions/fork-pr-contributor-approval'
  ];
  const missing = commands.filter((command) => {
    const row = doc.split('\n').find((line) => line.includes(command)) ?? '';
    return !row.includes('"approval_policy": "all_external_contributors"');
  });
  assert.deepEqual(missing, [],
    'an organization approval policy can be overridden by core; both must require all external contributors');
});

test('E58 R8 review: private fork workflow approval uses its own gate at both policy levels', () => {
  const doc = readFileSync('docs/skin-repository.md', 'utf8');
  const commands = [
    'gh api orgs/<org>/actions/permissions/fork-pr-workflows-private-repos',
    'gh api repos/<org>/<site>/actions/permissions/fork-pr-workflows-private-repos'
  ];
  const missing = commands.filter((command) => {
    const row = doc.split('\n').find((line) => line.includes(command)) ?? '';
    return !row.includes('"require_approval_for_fork_pr_workflows": true');
  });
  assert.deepEqual(missing, [],
    'public-fork contributor approval does not gate private forks; require the private approval switch at both levels');
});
