import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { parse } from 'yaml';

// E59: how a dev host finds the site's tracked dev settings and the reset's
// declaration, at the level of deploy/run.sh and the dev compose overlay. No
// application code: the personas, the seed and the docs are
// e59-dev-data.test.ts.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
type Service = Record<string, any>;
const services = (path: string) =>
	(parse(read(path), { merge: true }) as { services: Record<string, Service> }).services;

// deploy/run.sh, copied into a scratch tree with a stub `docker` on PATH that
// records how it was called. REPO_ROOT is wherever the script sits, so the
// copy reads the scratch tree's deploy/deploy.env and nothing of this one's.
// `compose config` goes to real compose, because run.sh asks it which settings
// file the overlay would load; it only reads files.
const scratch = mkdtempSync(join(tmpdir(), 'e59-run-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const realDocker = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
const emptySecrets = mkdtempSync(join(scratch, 'secrets-'));
writeFileSync(join(emptySecrets, '.env'), '');

function runSh(
	deployEnv: string | null,
	args: string[],
	extraEnv: Record<string, string> = {},
	files: Record<string, string> = {}
) {
	const dir = mkdtempSync(join(scratch, 'tree-'));
	mkdirSync(join(dir, 'deploy'));
	mkdirSync(join(dir, 'scripts'));
	mkdirSync(join(dir, 'bin'));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(dir, path, '..'), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	copyFileSync(join(ROOT, 'deploy/run.sh'), join(dir, 'deploy/run.sh'));
	writeFileSync(join(dir, 'scripts/seed.ts'), '');
	if (deployEnv !== null) writeFileSync(join(dir, 'deploy/deploy.env'), deployEnv);
	const log = join(dir, 'docker.log');
	writeFileSync(
		join(dir, 'bin/docker'),
		`#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase " $* " in *" config "*|*ClientInfo*) exec '${realDocker}' "$@" ;; esac\nexit 0\n`
	);
	chmodSync(join(dir, 'bin/docker'), 0o755);
	// `pnpm test` exports SKIN_DIR, and compose ranks the shell above every env file.
	const { SKIN_DIR: _runner, ...inherited } = process.env;
	const r = spawnSync('bash', [join(dir, 'deploy/run.sh'), ...args], {
		encoding: 'utf8',
		env: { ...inherited, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, ...extraEnv }
	});
	let calls = '';
	try {
		calls = readFileSync(log, 'utf8');
	} catch {
		/* docker never ran */
	}
	return { status: r.status, stderr: r.stderr, calls };
}

test('E59 R3: run.sh seed --reset refuses, without touching docker, unless deploy.env says dev', () => {
	const cases: [string, string | null, Record<string, string>][] = [
		['no deploy.env', null, {}],
		['no LOREM_ENVIRONMENT', 'COMPOSE_PROJECT_NAME=lorem-host\n', {}],
		['production', 'LOREM_ENVIRONMENT=prod\n', {}],
		['only the shell says dev', 'COMPOSE_PROJECT_NAME=lorem-host\n', { LOREM_ENVIRONMENT: 'dev' }],
		['commented out', '#LOREM_ENVIRONMENT=dev\n', {}]
	];
	for (const [name, env, extra] of cases) {
		const r = runSh(env, ['seed', '--personas', '--reset'], extra);
		assert.equal(r.status, 1, `${name}: ${r.stderr}`);
		assert.match(
			r.stderr,
			/seed --reset deletes this deployment's members, and runs only on dev/,
			name
		);
		assert.equal(r.calls, '', `${name}: docker ran`);
	}
});

test('E59 R3: on dev, run.sh hands the declaration to the container and runs the reset', () => {
	const r = runSh('LOREM_ENVIRONMENT=dev\n', ['seed', '--reset'], {
		LOREM_SECRETS_DIR: emptySecrets
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(
		r.calls,
		/compose .*--profile migrate run --build --rm -e LOREM_ENVIRONMENT=dev migrate pnpm exec tsx scripts\/seed\.ts --reset$/m
	);
	// A plain seed is not a reset and is not held to it.
	const plain = runSh(null, ['seed', '--personas']);
	assert.equal(plain.status, 0, plain.stderr);
	assert.match(
		plain.calls,
		/run --build --rm migrate pnpm exec tsx scripts\/seed\.ts --personas$/m
	);
});

test('E59 R5: run.sh layers the tracked dev settings under the secrets file, on dev alone', () => {
	const settings = { 'skin/site/deploy/dev.env': 'LOREM_ENVIRONMENT=dev\nSITE_GATE=password\n' };
	const host = `LOREM_ENVIRONMENT=dev\nSKIN_DIR=skin/site\nLOREM_SECRETS_DIR=${emptySecrets}\n`;
	const dev = runSh(host, ['seed', '--reset'], {}, settings);
	assert.equal(dev.status, 0, dev.stderr);
	assert.match(
		dev.calls,
		new RegExp(
			`^compose --env-file skin/site/deploy/dev\\.env --env-file ${emptySecrets}/\\.env --env-file deploy/deploy\\.env --profile migrate run `,
			'm'
		)
	);

	// SKIN_DIR from the secrets file, where a host may keep it.
	const secretsDir = mkdtempSync(join(scratch, 'secrets-'));
	writeFileSync(join(secretsDir, '.env'), 'SKIN_DIR=skin/site\n');
	const viaSecrets = runSh(
		`LOREM_ENVIRONMENT=dev\nLOREM_SECRETS_DIR=${secretsDir}\n`,
		['prune-audit'],
		{},
		{ ...settings, 'scripts/prune-audit.ts': '' }
	);
	assert.equal(viaSecrets.status, 0, viaSecrets.stderr);
	assert.match(viaSecrets.calls, /^compose --env-file skin\/site\/deploy\/dev\.env /m);

	const prod = runSh(
		'SKIN_DIR=skin/site\n',
		['seed', '--personas'],
		{ LOREM_ENVIRONMENT: 'dev' },
		settings
	);
	assert.equal(prod.status, 0, prod.stderr);
	assert.doesNotMatch(prod.calls, /dev\.env/);

	const mislabeled = runSh(
		host,
		['seed', '--personas'],
		{},
		{
			'skin/site/deploy/dev.env': 'LOREM_ENVIRONMENT=production\nSITE_GATE=off\n'
		}
	);
	assert.equal(mislabeled.status, 1);
	assert.match(mislabeled.stderr, /sets LOREM_ENVIRONMENT=production, not dev/);
	assert.doesNotMatch(mislabeled.calls, / run /, 'docker ran the script');
});

test('E59 R5: the dev overlay loads the tracked settings under the secrets file', () => {
	const prod = services('docker-compose.yml');
	const dev = services('deploy/mailpit.compose.yml');
	for (const service of ['lorem-host', 'migrate']) {
		assert.deepEqual(
			dev[service].env_file,
			[
				{ path: '${SKIN_DIR:-skin/default}/deploy/dev.env', required: false },
				prod[service].env_file
			],
			`${service}: the tracked dev settings sit under the secrets file`
		);
	}
	assert.equal(read('deploy/mailpit.compose.yml').match(/^ {4}env_file: !override$/gm)?.length, 2);
});
