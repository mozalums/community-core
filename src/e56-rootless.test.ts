import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';

// E56: each environment deploys from its own unprivileged account on its own
// rootless daemon, so a commit on main costs one environment, not the host.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const deployment = read('docs/deployment.md');
const section = (heading: string) => deployment.split(new RegExp(`^## ${heading}$`, 'm'))[1]?.split(/^## /m)[0] ?? '';
const rootless = section('Rootless accounts');

test('E56 R4: deployment.md describes the rootless layout before the sudo one, and calls sudo the less isolated choice', () => {
	assert.ok(rootless, 'no Rootless accounts section');
	assert.ok(deployment.indexOf('## Rootless accounts') < deployment.indexOf('## First install'));
	assert.match(rootless, /`LOREM_DOCKER_MODE=sudo`[^\n]*\nIt is the less isolated choice\./);
	assert.match(section('Pinned layout'), /\[rootless accounts\]\(#rootless-accounts\)[^\n]*`core\/deploy\/deploy\.sh --yes`/);
	assert.match(read('deploy/deploy.env.example'), /^#LOREM_DOCKER_MODE=rootless$/m);
});

test('E56 R3: each account owns a 700 secrets and dumps directory, and names the other account as its peer', () => {
	assert.match(rootless, /mkdir -m 700 \/home\/community-prod\/secrets \/home\/community-prod\/dumps/);
	assert.match(rootless, /mode `600`, owned by the account/);
	const env = rootless.match(/```dotenv\n([\s\S]*?)```/)?.[1] ?? '';
	assert.match(env, /^LOREM_SECRETS_DIR=\/home\/community-prod\/secrets$/m);
	assert.match(env, /^LOREM_BACKUP_DIR=\/home\/community-prod\/dumps$/m);
	assert.match(env, /^COMPOSE_PROJECT_NAME=community-prod$/m);
	const peers = env.match(/^LOREM_PEER_PATHS="([^"]*)"$/m)?.[1].split(' ') ?? [];
	assert.deepEqual(peers, [
		'/home/community-dev/secrets/.env',
		'/home/community-dev/.local/share/docker/volumes',
		'/home/community-dev/dumps'
	]);
});

test('E56 R5: the app publishes on a per-environment loopback port, keeps its hardening, and logs to journald', () => {
	const app = (parse(read('docker-compose.yml'), { merge: true }) as { services: Record<string, any> }).services[
		'lorem-host'
	];
	assert.deepEqual(app.ports, ['${LOREM_BIND_ADDR:-127.0.0.1}:${LOREM_HOST_PORT:-5880}:5880']);
	assert.equal(app.read_only, true);
	assert.deepEqual(app.cap_drop, ['ALL']);
	assert.ok(app.security_opt.includes('no-new-privileges:true'));
	assert.equal(app.logging.driver, 'journald');
	assert.match(rootless, /`proxy_pass http:\/\/127\.0\.0\.1:5880;` for production, `5881` for dev/);
	assert.match(rootless, /stay on the `journald` driver/);
	assert.match(rootless, /builtin driver, which binds on the host/);
});

test('E56 R10: the unit runs the launcher from the path the install steps put it at', () => {
	const unit = read('deploy/rootless/docker.service');
	const exec = unit.match(/^ExecStart=(.*)$/m)?.[1];
	assert.equal(exec, '/usr/local/lib/lorem-host/dockerd-rootless');
	assert.match(unit, /^Type=notify$/m);
	assert.match(unit, /^Delegate=yes$/m);
	assert.match(unit, /^WantedBy=default\.target$/m);
	for (const step of [
		'apt-get install -y uidmap rootlesskit slirp4netns',
		`install -D -o root -g root -m 755 deploy/rootless/dockerd-rootless ${exec}`,
		'adduser --disabled-password',
		'loginctl enable-linger community-prod',
		'deploy/rootless/docker.service /home/community-prod/.config/systemd/user/docker.service',
		'systemctl --user enable --now docker'
	]) {
		assert.ok(rootless.includes(step), `the install steps do not say: ${step}`);
	}
});

test('E56 R10: the launcher passes bash -n and both phases run against stub rootlesskit and dockerd', () => {
	const run = spawnSync('bash', [join(ROOT, 'deploy/rootless/dockerd-rootless.test.sh')], { encoding: 'utf8' });
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.match(run.stdout, /^ok {3}syntax: bash -n/m);
	assert.match(run.stdout, /^ok {3}phase one:/m);
	assert.match(run.stdout, /^ok {3}phase two:/m);
});
