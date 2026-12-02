import re
import shlex
import subprocess
import unittest
from pathlib import Path

ROOT = Path.cwd()
HELPERS = (ROOT / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
HELPERS = re.sub(r'^HERE=.*$', 'HERE=' + shlex.quote(str(ROOT / 'deploy')), HELPERS, flags=re.M)


class IsolationReviewRoundFour(unittest.TestCase):
    def test_invalid_symlink_target_cannot_replace_peer_secrets(self):
        body = r'''
[[ $EUID -ne 0 ]] || exit 1
fixture
trap cleanup EXIT
mkdir -p "$T/peer/volumes" "$T/peer/dumps"
echo peer-secret > "$T/peer/actual.env"
echo ordinary-file > "$T/peer/file"
ln -s "$T/peer/file/../actual.env" "$T/peer/link-dotdot"
ln -s "$T/peer/file/" "$T/peer/link-slash"
chmod 000 "$T/peer/file" "$T/peer/volumes" "$T/peer/dumps"
failed=0
for link in "$T/peer/link-dotdot" "$T/peer/link-slash"; do
    python3 - "$link" <<'CHECK' || exit 1
import errno,os,sys
try: os.stat(sys.argv[1])
except OSError as e:
    assert e.errno == errno.ENOTDIR, e
    print(os.path.basename(sys.argv[1])+': os.stat -> ENOTDIR (not a resource)')
else: raise AssertionError('expected ENOTDIR')
CHECK
    for env in dev prod; do
        for args in --dry-run --check-isolation; do
            LOREM_PEER_PATHS="$link $T/peer/volumes $T/peer/dumps" \
                STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" standalone "$args"
            printf '%s %s %s rc=%s\n' "$env" "$args" "${link##*/}" "$rc"
            sed -n '/separated:/p; /isolated:/p' "$T/out"
            [[ $rc == 2 ]] && ! out_has 'separated:' && ! out_has 'isolated:' || failed=1
        done
    done
done
printf 'unexamined secrets remain readable: '; cat "$T/peer/actual.env" || exit 1
[[ $failed == 0 ]]
'''
        result = subprocess.run(['bash'], input=HELPERS + '\n' + body, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT)
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
