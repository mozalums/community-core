from pathlib import Path
import os
import subprocess
import time
import uuid

root = Path.cwd()
name = 'e59-review-pg-' + uuid.uuid4().hex[:8]
def run(*args, **kwargs):
    return subprocess.run(args, text=True, check=True, **kwargs)

try:
    run('docker', 'run', '--detach', '--name', name,
        '-e', 'POSTGRES_PASSWORD=fixture-password', '-e', 'POSTGRES_USER=lorem',
        '-e', 'POSTGRES_DB=lorem', '-p', '127.0.0.1::5432', 'postgres:17.4-alpine',
        stdout=subprocess.DEVNULL)
    for _ in range(40):
        ready = subprocess.run(
            ['docker', 'exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'lorem'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if ready.returncode == 0:
            break
        time.sleep(.5)
    else:
        raise RuntimeError('Postgres did not start')
    port = run('docker', 'port', name, '5432', stdout=subprocess.PIPE).stdout.strip().rsplit(':', 1)[1]
    env = {**os.environ, 'SKIN_DIR': 'skin/default',
           'AUDIT_TEST_DATABASE_URL': f'postgres://lorem:fixture-password@127.0.0.1:{port}/lorem'}
    result = subprocess.run(
        ['node', '--import', 'tsx', '--import', './src/lib/skin/register-node.ts',
         '--experimental-test-module-mocks', '--test', '--test-concurrency=2',
         'src/lib/server/personas.pg.test.ts', 'scripts/e59-review-seed.test.mjs'],
        cwd=root, env=env, text=True)
    assert result.returncode == 0, 'Persona suites must pass together on a fresh test database'
finally:
    run('docker', 'rm', '--force', '--volumes', name, stdout=subprocess.DEVNULL)
