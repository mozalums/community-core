import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

// A tester's whole sign-in on a dev stack, through the real compose files: the
// app built from this tree, Postgres, Redis and the Mailpit file loaded the way
// a dev deploy/deploy.env loads it (COMPOSE_FILE). Seeds with --reset, asks for
// a link for a persona, reads it out of Mailpit's API behind the shared gate
// password, and confirms it into a session. Builds the image, so it runs only
// when asked:
//
//   E59_E2E=1 pnpm test
//
// The one file this adds is a logging override: the stack logs to journald,
// which a developer's Docker Desktop does not have.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const opts = { skip: process.env.E59_E2E === '1' ? false : 'E59_E2E unset', timeout: 1_200_000 };

const PERSONA = 'member@example.test';
const tmp = mkdtempSync(join(tmpdir(), 'e59-'));
const project = `e59e2e${randomBytes(3).toString('hex')}`;
const gatePassword = randomBytes(12).toString('hex');
let appPort = 0;
let mailPort = 0;
let hostEnv = '';
let secretsEnv = '';

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});
}

function compose(...args: string[]) {
	const r = spawnSync(
		'docker',
		['compose', '--env-file', secretsEnv, '--env-file', hostEnv, ...args],
		{
			cwd: ROOT,
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024
		}
	);
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

before(async () => {
	if (opts.skip) return;
	appPort = await freePort();
	mailPort = await freePort();
	const secrets = join(tmp, 'secrets');
	spawnSync('mkdir', ['-p', secrets]);
	const db = { user: 'lorem', password: randomBytes(8).toString('hex'), name: 'lorem' };
	writeFileSync(
		join(secrets, 'postgres.env'),
		`POSTGRES_USER=${db.user}\nPOSTGRES_PASSWORD=${db.password}\nPOSTGRES_DB=${db.name}\n`
	);
	secretsEnv = join(secrets, '.env');
	writeFileSync(
		secretsEnv,
		[
			'HOST=0.0.0.0',
			`ORIGIN=http://127.0.0.1:${appPort}`,
			'PUBLIC_BASE_DOMAIN=example.test',
			'LOREM_REDIS_PREFIX=e59',
			`POSTGRES_DATABASE=${db.name}`,
			`POSTGRES_USER=${db.user}`,
			`POSTGRES_PASSWORD=${db.password}`,
			'SITE_GATE=password',
			`SITE_GATE_PASSWORD=${gatePassword}`,
			'MAIL_TRANSPORT=smtp',
			'SMTP_HOST=mailpit',
			'SMTP_PORT=1025',
			'SMTP_USER=dev',
			'SMTP_PASSWORD=dev',
			'ADMIN_SUBJECTS=email:admin@example.test',
			''
		].join('\n')
	);
	const logging = join(tmp, 'logging.yml');
	writeFileSync(
		logging,
		`services:\n${['lorem-host', 'postgres', 'redis', 'mailpit']
			.map((s) => `  ${s}:\n    logging: !override\n      driver: json-file\n`)
			.join('')}`
	);
	hostEnv = join(tmp, 'deploy.env');
	writeFileSync(
		hostEnv,
		[
			`LOREM_SECRETS_DIR=${secrets}`,
			`COMPOSE_PROJECT_NAME=${project}`,
			`LOREM_HOST_PORT=${appPort}`,
			`LOREM_MAIL_UI_PORT=${mailPort}`,
			`COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml:${logging}`,
			'LOREM_ENVIRONMENT=dev',
			''
		].join('\n')
	);
});

after(() => {
	if (!opts.skip) compose('--profile', 'migrate', 'down', '-v', '--remove-orphans');
	rmSync(tmp, { recursive: true, force: true });
});

const app = (path: string) => `http://127.0.0.1:${appPort}${path}`;
const mail = (path: string) => `http://127.0.0.1:${mailPort}/_mail${path}`;
const cookieOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(';')[0])
		.join('; ');

test('E59 R6: a persona signs in with a link read out of Mailpit', opts, async () => {
	const seeded = compose(
		'--profile',
		'migrate',
		'run',
		'--build',
		'--rm',
		'-e',
		'LOREM_ENVIRONMENT=dev',
		'migrate',
		'pnpm',
		'exec',
		'tsx',
		'scripts/seed.ts',
		'--reset'
	);
	assert.equal(seeded.status, 0, seeded.out);
	assert.match(seeded.out, /persona member: member@example\.test/);

	const up = compose('up', '-d', '--build', '--wait');
	assert.equal(up.status, 0, up.out);

	// R4: SMTP reaches Mailpit on the compose network and nowhere else.
	// `compose port` prints `:0` for a port it does not publish.
	const smtp = compose('port', 'mailpit', '1025');
	assert.doesNotMatch(smtp.out, /:[1-9]\d*\s*$/, `mailpit's SMTP port is published: ${smtp.out}`);

	const gate = await fetch(app('/'), {
		method: 'POST',
		redirect: 'manual',
		headers: { origin: app('') },
		body: new URLSearchParams({ 'gate-password': gatePassword })
	});
	assert.equal(gate.status, 303);
	const gateCookie = cookieOf(gate);

	const sent = await fetch(app('/auth/magic/send'), {
		method: 'POST',
		headers: { origin: app(''), cookie: gateCookie, 'content-type': 'application/json' },
		body: JSON.stringify({ email: PERSONA, callbackUrl: '/' })
	});
	assert.equal(sent.status, 200, await sent.text());

	// R5: the inbox answers the gate password and nothing less.
	assert.equal((await fetch(mail('/api/v1/messages'))).status, 401);
	const auth = {
		authorization: `Basic ${Buffer.from(`tester:${gatePassword}`).toString('base64')}`
	};

	let id = '';
	for (let i = 0; i < 40 && !id; i++) {
		const r = await fetch(mail(`/api/v1/search?query=${encodeURIComponent(`to:${PERSONA}`)}`), {
			headers: auth
		});
		assert.equal(r.status, 200);
		id = ((await r.json()) as { messages: { ID: string }[] }).messages[0]?.ID ?? '';
		if (!id) await new Promise((res) => setTimeout(res, 500));
	}
	assert.ok(id, `no message for ${PERSONA} reached Mailpit:\n${compose('logs', 'lorem-host').out}`);

	const message = (await (
		await fetch(mail(`/api/v1/message/${id}`), { headers: auth })
	).json()) as {
		Text: string;
	};
	const link = message.Text.match(/https?:\/\/\S+\/auth\/magic\?token=[\w-]+/)?.[0];
	assert.ok(link, `no sign-in link in:\n${message.Text}`);
	const token = new URL(link).searchParams.get('token')!;

	const landing = await fetch(app(`/auth/magic?token=${token}`), {
		headers: { cookie: gateCookie }
	});
	assert.equal(landing.status, 200);
	assert.match(await landing.text(), new RegExp(PERSONA.replace('.', '\\.')));

	const confirmed = await fetch(app('/auth/magic?/confirm'), {
		method: 'POST',
		redirect: 'manual',
		headers: { origin: app(''), cookie: gateCookie, accept: 'text/html' },
		body: new URLSearchParams({ token })
	});
	assert.equal(confirmed.status, 303, await confirmed.text());
	const session = cookieOf(confirmed);
	assert.match(session, /community_session=/);

	// Signed in: /login sends a session holder straight on.
	const login = await fetch(app('/login'), {
		redirect: 'manual',
		headers: { cookie: `${gateCookie}; ${session}` }
	});
	assert.equal(login.status, 303);
});
