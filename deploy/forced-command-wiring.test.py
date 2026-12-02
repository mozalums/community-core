from pathlib import Path
import shlex
import subprocess
import sys

root = Path.cwd()
source = (root / 'deploy/deploy.test.sh').read_text()
setup = source.split('# ----------------------------------------------------------------- layout ----')[0]
setup = setup.replace('HERE=$(cd -- "${BASH_SOURCE[0]%/*}" && pwd) || exit 1',
                      'HERE=' + shlex.quote(str(root / 'deploy')))
probe = r"""
fixture
trap cleanup EXIT
promoted=$(sha "$T/site.git" main)
echo newer >"$T/site-src/NEWER"
g "$T/site-src" add NEWER
g "$T/site-src" commit --quiet -m newer
g "$T/site-src" push --quiet origin main
newer=$(sha "$T/site.git" main)
if [[ $COMMAND_MODE == e56 ]]; then
    SSH_ORIGINAL_COMMAND="$promoted" pinned --yes
else
    PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" SSH_ORIGINAL_COMMAND="$promoted" \
        "$T/host/core/deploy/forced-command.sh" production </dev/null >"$T/out" 2>&1
    rc=$?
fi
actual=$(cat "$T/built-sha")
printf 'mode=%s rc=%s promoted=%s newer=%s actual=%s\n' "$COMMAND_MODE" "$rc" "$promoted" "$newer" "$actual"
[[ $rc == 0 && $actual == "$promoted" ]]
"""
results = []
for mode in ['e57', 'e56']:
    result = subprocess.run(['bash', '-c', 'COMMAND_MODE=' + mode + '\n' + setup + probe],
                            text=True, capture_output=True)
    print(result.stdout, end='')
    if result.returncode:
        print('FAIL: the E56 authorized_keys command does not preserve the requested production commit')
    results.append(result.returncode)
sys.exit(1 if any(results) else 0)
