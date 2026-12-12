import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { parse } from 'yaml';

// E57: a pull request deploys nowhere, a merge to main deploys dev, and
// production deploys only a commit a maintainer promotes after dev runs it.
// Each trigger is driven against the site workflow's own expressions and
// scripts, and the production key's forced command against its parser.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const WORKFLOW = 'skin-repository/.github/workflows/ci.yml';
const noStarter =
	!existsSync(join(ROOT, WORKFLOW)) && 'this tree carries no skin-repository starter files';

type Step = {
	name?: string;
	uses?: string;
	run?: string;
	if?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
};
type Job = {
	needs?: string | string[];
	if?: string;
	permissions?: Record<string, string>;
	concurrency?: Record<string, unknown>;
	steps: Step[];
};
type Workflow = {
	on: Record<string, unknown>;
	permissions?: Record<string, string>;
	jobs: Record<string, Job>;
};
const ci: Workflow = noStarter ? (undefined as unknown as Workflow) : parse(read(WORKFLOW));

const scratch: string[] = [];
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), 'e57-'));
	scratch.push(dir);
	return dir;
}
const IDENT = {
	GIT_AUTHOR_NAME: 'Test',
	GIT_AUTHOR_EMAIL: 'test@example.org',
	GIT_COMMITTER_NAME: 'Test',
	GIT_COMMITTER_EMAIL: 'test@example.org',
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1'
};
function git(cwd: string, ...args: string[]): string {
	const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT } });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}
function commit(dir: string, file: string, text: string): string {
	mkdirSync(dirname(join(dir, file)), { recursive: true });
	writeFileSync(join(dir, file), text);
	git(dir, 'add', '-A');
	git(dir, 'commit', '--quiet', '-m', `${file}: ${text}`);
	return git(dir, 'rev-parse', 'HEAD');
}
type Run = { status: number; out: string };
/** Runs a step's shell the way the runner does, without blocking the event loop the stub server needs. */
function bash(block: string, cwd: string, env: Record<string, string>): Promise<Run> {
	return new Promise((resolve) => {
		execFile(
			'bash',
			['-e', '-o', 'pipefail', '-c', block],
			{ cwd, env: { ...process.env, ...IDENT, ...env } },
			(err, stdout, stderr) =>
				resolve({
					status: err ? Number((err as { code?: number }).code ?? 1) : 0,
					out: stdout + stderr
				})
		);
	});
}
const step = (job: Job, name: string) => {
	const s = job.steps.find((x) => x.name === name);
	assert.ok(s, `no step named ${name}`);
	return s;
};
const SHA = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------
// GitHub's expression language, as far as this workflow uses it: context
// paths, string literals, ==, !=, !, && and || with GitHub's value semantics
// (each returns an operand, and strings compare without regard to case). An
// expression outside that subset throws, so the workflow cannot grow a
// condition these tests silently misread.
// ---------------------------------------------------------------------------

type Value = string | boolean | null;
type Context = Record<string, unknown>;

function evaluate(source: string, context: Context): Value {
	const text = source.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
	const tokens = text.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*|\S/g) ?? [];
	let at = 0;
	const peek = () => tokens[at];
	const take = (want?: string) => {
		const t = tokens[at++];
		if (want !== undefined && t !== want)
			throw new Error(`expected ${want}, found ${t} in ${source}`);
		return t;
	};
	const truthy = (v: Value) => v !== null && v !== false && v !== '';
	const lookup = (path: string): Value => {
		if (path === 'true') return true;
		if (path === 'false') return false;
		if (path === 'null') return null;
		let v: unknown = context;
		for (const part of path.split('.')) v = (v as Record<string, unknown> | undefined)?.[part];
		if (v === undefined || v === null) return null;
		if (typeof v === 'string' || typeof v === 'boolean') return v;
		throw new Error(`${path} is not a scalar`);
	};
	const primary = (): Value => {
		const t = take();
		if (t === undefined) throw new Error(`unexpected end of ${source}`);
		if (t === '(') {
			const v = or();
			take(')');
			return v;
		}
		if (t === '!') return !truthy(primary());
		if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
		if (/^[A-Za-z_]/.test(t)) {
			if (peek() === '(')
				throw new Error(`function ${t}() is outside the subset these tests evaluate`);
			return lookup(t);
		}
		throw new Error(`unexpected ${t} in ${source}`);
	};
	const equal = (a: Value, b: Value) =>
		typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;
	const comparison = (): Value => {
		const left = primary();
		if (peek() === '==' || peek() === '!=') {
			const op = take();
			const right = primary();
			return op === '==' ? equal(left, right) : !equal(left, right);
		}
		return left;
	};
	const and = (): Value => {
		let v = comparison();
		while (peek() === '&&') {
			take();
			const r = comparison();
			v = truthy(v) ? r : v;
		}
		return v;
	};
	const or = (): Value => {
		let v = and();
		while (peek() === '||') {
			take();
			const r = and();
			v = truthy(v) ? v : r;
		}
		return v;
	};
	const value = or();
	if (at !== tokens.length) throw new Error(`trailing ${tokens.slice(at).join(' ')} in ${source}`);
	return value;
}

const COMMIT = 'c'.repeat(40);
const EVENTS: Record<string, Context> = {
	pull_request: {
		github: {
			event_name: 'pull_request',
			ref: 'refs/pull/7/merge',
			event: { pull_request: { base: { sha: 'b'.repeat(40) } } }
		},
		inputs: {}
	},
	push: { github: { event_name: 'push', ref: 'refs/heads/main', event: {} }, inputs: {} },
	workflow_dispatch: {
		github: { event_name: 'workflow_dispatch', ref: 'refs/heads/main', event: {} },
		inputs: { commit: COMMIT }
	}
};

/** The jobs an event starts, given every job it needs succeeds. */
function reachable(context: Context): string[] {
	const started = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const [name, job] of Object.entries(ci.jobs)) {
			if (started.has(name)) continue;
			const needs = [job.needs ?? []].flat();
			if (!needs.every((n) => started.has(n))) continue;
			if (job.if !== undefined && !evaluate(job.if, context)) continue;
			started.add(name);
			grew = true;
		}
	}
	return [...started].sort();
}
const secretsIn = (job: Job) =>
	[...new Set(JSON.stringify(job).match(/secrets\.[A-Za-z0-9_]+/g) ?? [])].sort();

test(
	'E57 R1: a pull request runs check alone, with a read-only token and no secret in the job',
	{ skip: noStarter },
	() => {
		assert.deepEqual(reachable(EVENTS.pull_request), ['check']);
		assert.deepEqual(ci.permissions, { contents: 'read' });
		assert.deepEqual(ci.jobs.check.permissions, { contents: 'read' });
		assert.deepEqual(secretsIn(ci.jobs.check), []);
		// Not just this ref: no pull request ref reaches a deploy job.
		for (const ref of ['refs/heads/main', 'refs/pull/7/head', 'refs/pull/7/merge'])
			assert.deepEqual(
				reachable({ ...EVENTS.pull_request, github: { event_name: 'pull_request', ref } }),
				['check']
			);
	}
);

test(
	'E57 R2: a push to main deploys dev after check through the four DEV_DEPLOY_* secrets, and never cancels',
	{ skip: noStarter },
	async () => {
		assert.deepEqual(reachable(EVENTS.push), ['check', 'dev']);
		const { dev } = ci.jobs;
		assert.equal(dev.needs, 'check');
		assert.equal(dev.concurrency?.['cancel-in-progress'], false);
		assert.deepEqual(secretsIn(dev), [
			'secrets.DEV_DEPLOY_HOST',
			'secrets.DEV_DEPLOY_KNOWN_HOSTS',
			'secrets.DEV_DEPLOY_SSH_KEY',
			'secrets.DEV_DEPLOY_USER'
		]);
		// The dev key's forced command takes no command, so the workflow sends none.
		assert.match(
			step(dev, 'Deploy').run ?? '',
			/^\s*-i ~\/\.ssh\/id_deploy "\$\{DEPLOY_USER:-deploy\}@\$\{HOST\}"\s*$/m
		);
		const gate = step(dev, 'Deploy target configured?');
		for (const [env, status, ready] of [
			[{ KEY: '', HOST: '', KNOWN_HOSTS: '', DISABLED: '' }, 1, 'false'],
			[{ KEY: 'k', HOST: 'h', KNOWN_HOSTS: 'kh', DISABLED: '' }, 0, 'true'],
			[{ KEY: '', HOST: '', KNOWN_HOSTS: '', DISABLED: 'true' }, 0, 'false']
		] as const) {
			const output = join(tmp(), 'out');
			const r = await bash(gate.run ?? '', tmp(), { ...env, GITHUB_OUTPUT: output });
			assert.equal(r.status, status, r.out);
			assert.equal(readFileSync(output, 'utf8'), `ready=${ready}\n`);
		}
	}
);

/** A site origin with two commits on main and one on a branch, and a full clone of it as the runner's checkout. */
function siteFixture() {
	const origin = join(tmp(), 'site.git');
	git(tmpdir(), 'init', '--quiet', '--bare', '--initial-branch=main', origin);
	const src = tmp();
	git(src, 'init', '--quiet', '--initial-branch=main');
	git(src, 'remote', 'add', 'origin', `file://${origin}`);
	const first = commit(src, 'a.txt', 'one');
	const main = commit(src, 'a.txt', 'two');
	git(src, 'push', '--quiet', 'origin', 'main');
	git(src, 'checkout', '--quiet', '-b', 'topic');
	const off = commit(src, 'a.txt', 'off main');
	git(src, 'push', '--quiet', 'origin', 'topic');
	const runner = tmp();
	git(runner, 'clone', '--quiet', `file://${origin}`, '.');
	return { first, main, off, runner };
}

async function devServer(body: () => string): Promise<{ url: string; server: Server }> {
	const server = createServer((req, res) => {
		if (req.url === '/healthz') res.end(body());
		else res.writeHead(404).end();
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, server };
}

test(
	'E57 R3: a dispatch on main reaches production alone, after check ran on the promoted commit, through PROD_DEPLOY_*',
	{ skip: noStarter },
	() => {
		assert.deepEqual(reachable(EVENTS.workflow_dispatch), ['check', 'production']);
		const dispatch = ci.on.workflow_dispatch as { inputs: Record<string, { required?: boolean }> };
		assert.equal(dispatch.inputs.commit.required, true);
		// check runs on the promoted commit, and production waits for it to pass.
		const checkout = ci.jobs.check.steps[0];
		assert.equal(evaluate(String(checkout.with?.ref), EVENTS.workflow_dispatch), COMMIT);
		assert.equal(evaluate(String(checkout.with?.ref), EVENTS.push), '');
		assert.equal(evaluate(String(checkout.with?.ref), EVENTS.pull_request), '');
		const { production } = ci.jobs;
		assert.equal(production.needs, 'check');
		assert.doesNotMatch(production.if ?? '', /always|failure|cancelled|success/);
		assert.equal(production.concurrency?.['cancel-in-progress'], false);
		assert.deepEqual(secretsIn(production), [
			'secrets.PROD_DEPLOY_HOST',
			'secrets.PROD_DEPLOY_KNOWN_HOSTS',
			'secrets.PROD_DEPLOY_SSH_KEY',
			'secrets.PROD_DEPLOY_USER'
		]);
		// The gate runs before the step that holds the key, and holds no secret.
		const names = production.steps.map((s) => s.name);
		assert.ok(names.indexOf('Promotion allowed?') < names.indexOf('Deploy'));
		assert.deepEqual(secretsIn({ steps: [step(production, 'Promotion allowed?')] }), []);
		assert.equal(step(production, 'Promotion allowed?').if, undefined);
		assert.match(
			step(production, 'Deploy').run ?? '',
			/"\$\{DEPLOY_USER:-deploy\}@\$\{HOST\}" "\$COMMIT"\s*$/
		);
		assert.equal(step(production, 'Deploy').env?.COMMIT, '${{ inputs.commit }}');
		assert.equal(step(production, 'Promotion allowed?').env?.COMMIT, '${{ inputs.commit }}');
		// A dispatch from any other branch runs its own copy of this file, so it is
		// not admitted to production.
		assert.deepEqual(
			reachable({
				...EVENTS.workflow_dispatch,
				github: { event_name: 'workflow_dispatch', ref: 'refs/heads/topic' }
			}),
			['check']
		);
	}
);

test(
	'E57 R3: the promotion gate passes a commit on main that dev reports, and refuses every other case before connecting',
	{ skip: noStarter },
	async () => {
		const gate = step(ci.jobs.production, 'Promotion allowed?').run ?? '';
		const { first, main, off, runner } = siteFixture();
		let served = `ok ${main}`;
		const dev = await devServer(() => served);
		try {
			const promote = (commit: string, url = dev.url) =>
				bash(gate, runner, { COMMIT: commit, DEV_URL: url });

			let r = await promote(main);
			assert.equal(r.status, 0, r.out);
			assert.match(
				r.out,
				new RegExp(`promoting ${main}: on origin/main, checked, and running on dev`)
			);

			r = await promote(off);
			assert.notEqual(r.status, 0);
			assert.match(r.out, new RegExp(`::error::${off} is not on origin/main`));

			served = `ok ${main}`;
			r = await promote(first);
			assert.notEqual(r.status, 0, 'a commit on main that dev does not run passed');
			assert.match(r.out, new RegExp(`Dev reports 'ok ${main}', not 'ok ${first}'`));

			served = 'ok';
			r = await promote(main);
			assert.notEqual(r.status, 0, 'a dev that names no commit passed');

			served = `ok ${main}`;
			for (const bad of [
				main.slice(0, 7),
				main.toUpperCase(),
				`${main} `,
				`${main}\n::warning::x`,
				'HEAD',
				'origin/main',
				'',
				`${main.slice(0, 39)}g`
			]) {
				r = await promote(bad);
				assert.notEqual(r.status, 0, JSON.stringify(bad));
				assert.match(r.out, /::error::The commit input is not a full SHA/);
				assert.doesNotMatch(r.out, /::warning::x/);
			}

			r = await promote(main, '');
			assert.notEqual(r.status, 0);
			assert.match(r.out, /DEV_URL is unset/);

			r = await promote(main, 'http://127.0.0.1:1');
			assert.notEqual(r.status, 0);
			assert.match(r.out, /did not answer/);
		} finally {
			dev.server.close();
		}
	}
);

// ---------------------------------------------------------------------------
// The forced command
// ---------------------------------------------------------------------------

/** forced-command.sh beside a deploy.sh that records the arguments it got. */
function forcedCommand() {
	const dir = tmp();
	copyFileSync(join(ROOT, 'deploy/forced-command.sh'), join(dir, 'forced-command.sh'));
	writeFileSync(join(dir, 'deploy.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\n`);
	chmodSync(join(dir, 'forced-command.sh'), 0o755);
	chmodSync(join(dir, 'deploy.sh'), 0o755);
	return (mode: string | undefined, request: string | undefined) => {
		rmSync(join(dir, 'args'), { force: true });
		const env: Record<string, string | undefined> = {
			...process.env,
			SSH_ORIGINAL_COMMAND: request
		};
		if (request === undefined) delete env.SSH_ORIGINAL_COMMAND;
		const r = spawnSync(join(dir, 'forced-command.sh'), mode === undefined ? [] : [mode], {
			encoding: 'utf8',
			env
		});
		const args = existsSync(join(dir, 'args'))
			? readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')
			: null;
		return { status: r.status, stderr: r.stderr, args };
	};
}

test('E57 R4: the production key runs deploy.sh --yes --ref with exactly 40 hex characters, and refuses anything else', () => {
	const run = forcedCommand();
	const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
	assert.match(sha, SHA);
	assert.deepEqual(run('production', sha).args, ['--yes', '--ref', sha]);
	for (const bad of [
		undefined,
		'',
		sha.slice(0, 39),
		`${sha}0`,
		sha.toUpperCase(),
		` ${sha}`,
		`${sha} `,
		`${sha}\n`,
		`${sha};id`,
		`${sha} --rollback`,
		`--ref ${sha}`,
		'--rollback',
		'origin/main',
		'HEAD',
		`$(id)${sha.slice(5)}`,
		'g'.repeat(40),
		'٠'.repeat(40)
	]) {
		const r = run('production', bad);
		assert.equal(r.status, 1, JSON.stringify(bad));
		assert.equal(r.args, null, `${JSON.stringify(bad)} reached deploy.sh`);
		assert.match(r.stderr, /the production key takes one full commit SHA/);
	}
});

test('E57 R4: the dev key runs deploy.sh --yes and accepts no argument', () => {
	const run = forcedCommand();
	assert.deepEqual(run('dev', undefined).args, ['--yes']);
	assert.deepEqual(run('dev', '').args, ['--yes']);
	for (const bad of ['a'.repeat(40), '--ref v1.0.0', '--rollback', ' ']) {
		const r = run('dev', bad);
		assert.equal(r.status, 1, JSON.stringify(bad));
		assert.equal(r.args, null);
		assert.match(r.stderr, /the dev key takes no command/);
	}
	for (const mode of [undefined, '', 'www', 'prod']) {
		const r = run(mode, 'a'.repeat(40));
		assert.equal(r.status, 1, String(mode));
		assert.equal(r.args, null);
	}
});

test(
	'E57 R4: the requested production commit deploys whichever key line the host carries',
	{ skip: process.platform === 'win32' && 'the deploy fixture needs bash and git' },
	() => {
		const r = spawnSync('python3', ['deploy/forced-command-wiring.test.py'], {
			cwd: ROOT,
			encoding: 'utf8',
			timeout: 110_000
		});
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
	}
);

test('E57 R4: deployment.md forces each environment key to its own mode of forced-command.sh', () => {
	const doc = read('docs/deployment.md');
	assert.match(
		doc,
		/restrict,command="\/home\/community-prod\/www\/core\/deploy\/forced-command\.sh production"/
	);
	assert.match(
		doc,
		/restrict,command="\/home\/community-dev\/dev\/core\/deploy\/forced-command\.sh dev"/
	);
	assert.doesNotMatch(doc, /command="[^"]*deploy\.sh --yes"/);
});

// ---------------------------------------------------------------------------
// The token and the pin
// ---------------------------------------------------------------------------

test(
	'E57 R5: CORE_READ_TOKEN is gone from the workflow and the docs, and every checkout takes the workflow token',
	{ skip: noStarter },
	() => {
		assert.doesNotMatch(read(WORKFLOW), /CORE_READ_TOKEN/);
		assert.doesNotMatch(read('docs/skin-repository.md'), /CORE_READ_TOKEN/);
		assert.doesNotMatch(read('docs/deployment.md'), /CORE_READ_TOKEN/);
		for (const [name, job] of Object.entries(ci.jobs))
			for (const s of job.steps.filter((x) => x.uses?.startsWith('actions/checkout@')))
				assert.equal(s.with?.token, undefined, `${name} passes its checkout a token`);
	}
);

/**
 * A core origin with a release tag and a fork of it that tags a commit core
 * never released, and a site whose runner checkout pins core at `pin` and
 * whose .gitmodules names `url`.
 */
function pinFixture() {
	const core = join(tmp(), 'core.git');
	git(tmpdir(), 'init', '--quiet', '--bare', '--initial-branch=main', core);
	const coreSrc = tmp();
	git(coreSrc, 'init', '--quiet', '--initial-branch=main');
	git(coreSrc, 'remote', 'add', 'origin', `file://${core}`);
	const release = commit(coreSrc, 'core.txt', 'release');
	git(coreSrc, 'tag', 'v1.0.0');
	git(coreSrc, 'push', '--quiet', '--tags', 'origin', 'main');
	const fork = join(tmp(), 'fork.git');
	git(tmpdir(), 'clone', '--quiet', '--bare', `file://${core}`, fork);
	const forkSrc = tmp();
	git(forkSrc, 'clone', '--quiet', `file://${fork}`, '.');
	const planted = commit(forkSrc, 'core.txt', 'planted');
	git(forkSrc, 'tag', 'v9.9.9');
	git(forkSrc, 'push', '--quiet', '--tags', 'origin', 'main');
	const coreUrl = `file://${core}`;
	const forkUrl = `file://${fork}`;

	const siteOrigin = join(tmp(), 'site.git');
	git(tmpdir(), 'init', '--quiet', '--bare', '--initial-branch=main', siteOrigin);
	const site = tmp();
	git(site, 'init', '--quiet', '--initial-branch=main');
	git(site, 'remote', 'add', 'origin', `file://${siteOrigin}`);
	const gitmodules = (url: string) => `[submodule "core"]\n\tpath = core\n\turl = ${url}\n`;
	writeFileSync(join(site, '.gitmodules'), gitmodules(coreUrl));
	const base = commit(site, 'deploy/core-url', `${coreUrl}\n`);
	git(site, 'push', '--quiet', 'origin', 'main');

	/** Lays the runner's checkout out as actions/checkout would: core cloned from `url` at `pin`. */
	const layout = (url: string, pin: string, declared: string | null) => {
		writeFileSync(join(site, '.gitmodules'), gitmodules(url));
		if (declared === null) rmSync(join(site, 'deploy/core-url'), { force: true });
		else writeFileSync(join(site, 'deploy/core-url'), `${declared}\n`);
		rmSync(join(site, 'core'), { recursive: true, force: true });
		git(site, 'clone', '--quiet', url, 'core');
		git(join(site, 'core'), 'checkout', '--quiet', '--detach', pin);
	};
	return { site, base, release, planted, coreUrl, forkUrl, layout };
}

test(
	"E57 R6: the pin check passes core's own release and refuses a .gitmodules naming a fork whose tags would pass",
	{ skip: noStarter },
	async () => {
		const block = step(ci.jobs.check, 'Core is pinned to a release tag').run ?? '';
		const f = pinFixture();
		const pinCheck = (env: Record<string, string> = {}) =>
			bash(block, f.site, { BASE_SHA: '', ...env });

		f.layout(f.coreUrl, f.release, f.coreUrl);
		let r = await pinCheck();
		assert.equal(r.status, 0, r.out);
		assert.match(r.out, new RegExp(`core is pinned at v1\\.0\\.0 \\(${f.release}\\)`));

		// The fork's tag is real in the fork, and the pin check reads tags from it
		// no longer.
		f.layout(f.forkUrl, f.planted, f.coreUrl);
		r = await pinCheck();
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			new RegExp(`::error::\\.gitmodules must name ${f.coreUrl}, from deploy/core-url`)
		);

		// .gitmodules names core, but the checkout holds the fork's commit: core
		// never tagged it.
		f.layout(f.coreUrl, f.release, f.coreUrl);
		git(join(f.site, 'core'), 'fetch', '--quiet', f.forkUrl, 'main');
		git(join(f.site, 'core'), 'checkout', '--quiet', '--detach', f.planted);
		r = await pinCheck();
		assert.equal(r.status, 1, r.out);
		assert.match(
			r.out,
			new RegExp(`::error::core is pinned at ${f.planted}, which is not a v\\{major\\}`)
		);

		// A pull request that rewrites deploy/core-url to the fork as well is held to the base branch's.
		f.layout(f.forkUrl, f.planted, f.forkUrl);
		r = await pinCheck();
		assert.equal(r.status, 0, "without a base the declaration is the checkout's own");
		r = await pinCheck({ BASE_SHA: f.base });
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /from deploy\/core-url on the base branch/);

		// No declaration refuses, naming the file.
		f.layout(f.coreUrl, f.release, null);
		r = await pinCheck();
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error::deploy\/core-url is missing or empty/);

		// A second submodule entry at core leaves the URL ambiguous.
		f.layout(f.coreUrl, f.release, f.coreUrl);
		writeFileSync(
			join(f.site, '.gitmodules'),
			`[submodule "core"]\n\tpath = core\n\turl = ${f.coreUrl}\n[submodule "other"]\n\tpath = core\n\turl = ${f.forkUrl}\n`
		);
		r = await pinCheck();
		assert.equal(r.status, 1, r.out);
	}
);

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

test(
	'E57 R7: push reaches dev only among deploys, dispatch alone reaches production, and nothing else triggers',
	{ skip: noStarter },
	() => {
		assert.deepEqual(Object.keys(ci.on).sort(), ['pull_request', 'push', 'workflow_dispatch']);
		assert.deepEqual(ci.on.push, { branches: ['main'] });
		for (const [event, context] of Object.entries(EVENTS)) {
			const jobs = reachable(context);
			assert.equal(jobs.includes('dev'), event === 'push', `${event}: ${jobs}`);
			assert.equal(jobs.includes('production'), event === 'workflow_dispatch', `${event}: ${jobs}`);
		}
		// Every job is check or one of the two deploys, so no other job can carry a deploy.
		assert.deepEqual(Object.keys(ci.jobs).sort(), ['check', 'dev', 'production']);
		// The evaluator refuses what it does not model rather than guessing.
		assert.throws(
			() => evaluate("${{ always() && github.ref == 'x' }}", EVENTS.push),
			/outside the subset/
		);
	}
);

// ---------------------------------------------------------------------------
// Docs and /healthz
// ---------------------------------------------------------------------------

test('E57 R3: /healthz names the commit the image was built from', async (t) => {
	const href = pathToFileURL(join(ROOT, 'src/routes/healthz/+server.ts')).href;
	const { GET } = (await import(href)) as { GET: () => Response };
	const saved = process.env.LOREM_BUILD_SHA;
	t.after(() =>
		saved === undefined ? delete process.env.LOREM_BUILD_SHA : (process.env.LOREM_BUILD_SHA = saved)
	);
	process.env.LOREM_BUILD_SHA = `${COMMIT}\n`;
	let res = GET();
	assert.equal(res.status, 200);
	assert.equal(await res.text(), `ok ${COMMIT}`);
	for (const none of ['', 'unknown']) {
		process.env.LOREM_BUILD_SHA = none;
		res = GET();
		assert.equal(await res.text(), 'ok');
	}
});

test(
	'E57 R9: skin-repository.md and releasing.md describe the promotion, the eight secrets and the Write list as the only gate',
	{ skip: noStarter },
	() => {
		const page = read('docs/skin-repository.md');
		const section = (h: string) =>
			page.split(new RegExp(`^## ${h}$`, 'm'))[1]?.split(/^## /m)[0] ?? '';
		const ciSection = section('CI workflow');
		for (const env of ['DEV', 'PROD'])
			for (const s of ['SSH_KEY', 'HOST', 'KNOWN_HOSTS', 'USER'])
				assert.ok(
					ciSection.includes(`${env}_DEPLOY_${s}`),
					`CI workflow does not name ${env}_DEPLOY_${s}`
				);
		assert.match(ciSection, /workflow_dispatch/);
		assert.match(ciSection, /DEV_URL/);
		assert.match(ciSection, /deploy\/core-url/);
		assert.match(ciSection, /forced-command\.sh/);
		assert.match(section('Organization settings'), /The eight `\*_DEPLOY_\*` secrets/);
		assert.match(
			section('What the free plan does not enforce'),
			/Write list is the only thing that stops an unreviewed promotion/
		);
		const releasing = read('docs/releasing.md');
		const promote = releasing.split(/^## Promoting to production$/m)[1]?.split(/^## /m)[0] ?? '';
		assert.match(promote, /gh workflow run ci\.yml .*--ref main -f commit=[0-9a-f]{40}/);
		assert.match(promote, /\/healthz/);
	}
);

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

test("E57 R4: the production key's rollback request runs deploy.sh --rollback checked against its commit", () => {
	const run = forcedCommand();
	const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
	assert.deepEqual(run('production', `rollback ${sha}`).args, [
		'--yes',
		'--rollback',
		'--expect',
		sha
	]);
	for (const bad of [
		'rollback',
		`rollback ${sha.slice(0, 39)}`,
		`rollback  ${sha}`,
		` rollback ${sha}`,
		`Rollback ${sha}`,
		`rollback ${sha.toUpperCase()}`,
		`rollback ${sha}\n`,
		`rollback ${sha};id`,
		`rollback --ref ${sha}`
	]) {
		const r = run('production', bad);
		assert.equal(r.status, 1, JSON.stringify(bad));
		assert.equal(r.args, null, `${JSON.stringify(bad)} reached deploy.sh`);
	}
	const dev = run('dev', `rollback ${sha}`);
	assert.equal(dev.status, 1);
	assert.equal(dev.args, null);
});

test(
	'E57 R3: a rollback is a dispatch input that production reads with no more than actions: read',
	{ skip: noStarter },
	() => {
		const dispatch = ci.on.workflow_dispatch as {
			inputs: Record<string, { required?: boolean; type?: string; default?: unknown }>;
		};
		assert.deepEqual(
			{ ...dispatch.inputs.rollback, description: undefined },
			{ description: undefined, required: false, type: 'boolean', default: false }
		);
		assert.deepEqual(ci.jobs.production.permissions, { contents: 'read', actions: 'read' });
		for (const name of ['Promotion allowed?', 'Deploy'])
			assert.equal(step(ci.jobs.production, name).env?.ROLLBACK, '${{ inputs.rollback }}');
		assert.deepEqual(secretsIn({ steps: [step(ci.jobs.production, 'Promotion allowed?')] }), []);
	}
);

/** GitHub's run and job lists for the gate, recording each request's path and token. */
async function actionsServer(
	runs: () => { status: number; body: unknown },
	jobs: (id: string) => unknown
): Promise<{ url: string; server: Server; seen: string[] }> {
	const seen: string[] = [];
	const server = createServer((req, res) => {
		seen.push(`${req.headers.authorization} ${req.url}`);
		const listed = req.url?.match(/^\/repos\/org\/site\/actions\/workflows\/ci\.yml\/runs\?/);
		const run = req.url?.match(/^\/repos\/org\/site\/actions\/runs\/(\d+)\/jobs\?/);
		if (listed) {
			const r = runs();
			res.writeHead(r.status).end(JSON.stringify(r.body));
		} else if (run) res.end(JSON.stringify(jobs(run[1])));
		else res.writeHead(404).end();
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, server, seen };
}

test(
	'E57 R3: a rollback passes the gate only for a commit on main that an earlier production deploy on main ran',
	{ skip: noStarter },
	async () => {
		const gate = step(ci.jobs.production, 'Promotion allowed?').run ?? '';
		const { first, main, off, runner } = siteFixture();
		type Listed = { id: number; head_branch: string; display_title: string };
		let listed: Listed[] = [];
		let status = 200;
		const production: Record<string, string> = {};
		const api = await actionsServer(
			() => ({ status, body: { workflow_runs: listed } }),
			(id) => ({
				jobs: [
					{ name: 'check', conclusion: 'success' },
					{ name: 'production', conclusion: production[id] ?? 'success' }
				]
			})
		);
		// Dev serves main, which a rollback leaves; the gate must not ask it.
		const dev = await devServer(() => `ok ${main}`);
		try {
			const rollback = (commit: string, value = 'true') =>
				bash(gate, runner, {
					COMMIT: commit,
					ROLLBACK: value,
					DEV_URL: dev.url,
					GH_TOKEN: 'tok',
					API: api.url,
					REPO: 'org/site'
				});

			listed = [
				{ id: 12, head_branch: 'main', display_title: `Promote ${main}` },
				{ id: 11, head_branch: 'main', display_title: `Promote ${first}` }
			];
			let r = await rollback(first);
			assert.equal(r.status, 0, r.out);
			assert.match(r.out, new RegExp(`rolling back production to ${first}: .* by run 11`));
			assert.ok(
				api.seen.every((s) => s.startsWith('Bearer tok ')),
				api.seen.join('\n')
			);
			// GitHub's status=success filter has omitted runs that concluded
			// success, so the gate filters on the production job alone.
			assert.ok(
				api.seen.some(
					(s) =>
						/[?&]event=workflow_dispatch/.test(s) &&
						/[?&]branch=main/.test(s) &&
						!/[?&]status=/.test(s)
				)
			);

			listed = [{ id: 13, head_branch: 'main', display_title: `Roll back ${first}` }];
			r = await rollback(first);
			assert.equal(r.status, 0, r.out);

			for (const [why, runs, skip] of [
				[
					'no deploy of it',
					[{ id: 12, head_branch: 'main', display_title: `Promote ${main}` }],
					''
				],
				[
					'dispatched from another branch',
					[{ id: 14, head_branch: 'topic', display_title: `Promote ${first}` }],
					''
				],
				[
					'its production job skipped',
					[{ id: 15, head_branch: 'main', display_title: `Promote ${first}` }],
					'15'
				],
				[
					'a title naming a longer string',
					[{ id: 16, head_branch: 'main', display_title: `Promote ${first}x` }],
					''
				]
			] as const) {
				listed = [...runs];
				if (skip) production[skip] = 'skipped';
				r = await rollback(first);
				assert.notEqual(r.status, 0, why);
				assert.match(r.out, /::error::No successful production deploy of/, why);
			}

			listed = [{ id: 11, head_branch: 'main', display_title: `Promote ${off}` }];
			r = await rollback(off);
			assert.notEqual(r.status, 0);
			assert.match(r.out, new RegExp(`::error::${off} is not on origin/main`));

			status = 502;
			r = await rollback(first);
			assert.notEqual(r.status, 0);
			assert.match(r.out, /::error::The promotion history could not be read/);
			status = 200;

			r = await rollback(main, 'yes');
			assert.notEqual(r.status, 0);
			assert.match(r.out, /::error::The rollback input is 'yes', not true or false/);

			// Without a rollback the dev check still decides.
			r = await rollback(first, 'false');
			assert.notEqual(r.status, 0);
			assert.match(r.out, new RegExp(`Dev reports 'ok ${main}', not 'ok ${first}'`));
		} finally {
			api.server.close();
			dev.server.close();
		}
	}
);

test(
	'E57 R3: the deploy step sends "rollback <commit>" for a rollback and the bare commit otherwise',
	{ skip: noStarter || (process.platform === 'win32' && 'the deploy step needs bash') },
	async () => {
		const deploy = step(ci.jobs.production, 'Deploy').run ?? '';
		const dir = tmp();
		mkdirSync(join(dir, 'core/deploy'), { recursive: true });
		writeFileSync(
			join(dir, 'core/deploy/ci-deploy.sh'),
			`#!/bin/sh\nfor a; do last=$a; done\nprintf '%s' "$last" > "${dir}/request"\n`
		);
		chmodSync(join(dir, 'core/deploy/ci-deploy.sh'), 0o755);
		const send = async (rollback: string) => {
			const r = await bash(deploy, dir, {
				HOME: dir,
				COMMIT,
				ROLLBACK: rollback,
				KEY: 'k',
				HOST: 'h',
				KNOWN_HOSTS: 'h ssh-ed25519 x',
				DEPLOY_USER: ''
			});
			assert.equal(r.status, 0, r.out);
			return readFileSync(join(dir, 'request'), 'utf8');
		};
		assert.equal(await send('true'), `rollback ${COMMIT}`);
		assert.equal(await send('false'), COMMIT);
	}
);
