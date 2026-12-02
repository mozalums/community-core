import os
import re
import shlex
import subprocess
import unittest
from pathlib import Path

ROOT = Path.cwd()
HELPERS = (ROOT / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
HELPERS = re.sub(r'^HERE=.*$', 'HERE=' + shlex.quote(str(ROOT / 'deploy')), HELPERS, flags=re.M)


def run(body):
    result = subprocess.run(['bash'], input=HELPERS + '\nfixture\ntrap cleanup EXIT\n' + body,
                            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT)
    return result.returncode, result.stdout


class IsolationReview(unittest.TestCase):
    def test_documented_peer_config_is_sourceable(self):
        for path, pattern in [('docs/deployment.md', r'^LOREM_PEER_PATHS=.*$'),
                              ('deploy/deploy.env.example', r'^#LOREM_PEER_PATHS=.*$')]:
            with self.subTest(path=path):
                assignment = re.search(pattern, (ROOT / path).read_text(), re.M).group().lstrip('#')
                result = subprocess.run(['bash', '-euc', assignment + '\nprintf "%s\\n" "$LOREM_PEER_PATHS"'],
                                        text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                self.assertEqual(result.returncode, 0, result.stdout)
                self.assertEqual(len(result.stdout.split()), 3, result.stdout)

    def test_rootless_deploy_never_invokes_sudo(self):
        rc, out = run(r'''
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo secret > "$T/peer/secrets/.env"
chmod 000 "$T/peer/secrets/.env" "$T/peer/volumes" "$T/peer/dumps"
LOREM_PEER_PATHS="$T/peer/secrets/.env $T/peer/volumes $T/peer/dumps" standalone --dry-run
printf 'deploy rc=%s\n' "$rc"
cat "$T/out"
chmod -R u+rwx "$T/peer"
if [[ -s $T/sudo.log ]]; then cat "$T/sudo.log"; exit 1; fi
[[ $rc == 0 ]]
''')
        self.assertEqual(rc, 0, out)

    def test_failed_docker_inventory_cannot_certify_isolation(self):
        rc, out = run(r'''
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo secret > "$T/peer/secrets/.env"
chmod 000 "$T/peer/secrets/.env" "$T/peer/volumes" "$T/peer/dumps"
mv "$T/bin/docker" "$T/bin/docker-real"
cat > "$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == ps ]]; then echo 'inventory failed' >&2; exit 42; fi
exec "${0%/*}/docker-real" "$@"
STUB
chmod +x "$T/bin/docker"
LOREM_PEER_PATHS="$T/peer/secrets/.env $T/peer/volumes $T/peer/dumps" standalone --dry-run
printf 'deploy rc=%s (docker ps exits 42)\n' "$rc"
cat "$T/out"
chmod -R u+rwx "$T/peer"
[[ $rc == 2 ]] && ! out_has 'isolated:'
''')
        self.assertEqual(rc, 0, out)

    def test_unit_retains_the_contracted_install_path(self):
        unit = (ROOT / 'deploy/rootless/docker.service').read_text()
        expected = '/usr/local/lib/lorem-host/dockerd-rootless'
        actual = re.search(r'^ExecStart=(.*)$', unit, re.M).group(1)
        self.assertEqual(actual, expected)

    def test_peer_checks_cannot_be_skipped(self):
        rc, out = run(r'''
unset LOREM_PEER_PATHS
standalone --dry-run
printf 'deploy rc=%s (no peer paths)\n' "$rc"
cat "$T/out"
[[ $rc == 2 ]] && ! out_has 'isolated:'
''')
        self.assertEqual(rc, 0, out)


if __name__ == '__main__':
    unittest.main()
