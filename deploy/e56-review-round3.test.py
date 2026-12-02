import re
import shlex
import subprocess
import unittest
from pathlib import Path

ROOT = Path.cwd()
HELPERS = (ROOT / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
HELPERS = re.sub(r'^HERE=.*$', 'HERE=' + shlex.quote(str(ROOT / 'deploy')), HELPERS, flags=re.M)


class IsolationReviewRoundThree(unittest.TestCase):
    def test_hidden_directory_alias_cannot_replace_peer_dumps(self):
        body = r'''
fixture
trap cleanup EXIT
mkdir -p "$T/peer/secrets" "$T/peer/private/volumes" "$T/peer/dumps"
echo peer-secret > "$T/peer/secrets/.env"
echo peer-dump > "$T/peer/dumps/known.dump"
ln -s "$T/peer/private" "$T/peer/alias"
python3 - "$T/peer/private/volumes" "$T/peer/alias/volumes" <<'SAME'
import os, sys
assert os.path.samefile(*sys.argv[1:])
print('the two directory paths name the same object')
SAME
chmod 000 "$T/peer/secrets/.env" "$T/peer/private"
failed=0
for env in dev prod; do
    for args in --dry-run --check-isolation; do
        LOREM_PEER_PATHS="$T/peer/secrets/.env $T/peer/private/volumes $T/peer/alias/volumes" \
            STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" standalone "$args"
        printf '%s %s hidden duplicate rc=%s\n' "$env" "$args" "$rc"
        sed -n '/separated:/p; /isolated:/p' "$T/out"
        [[ $rc == 2 ]] && ! out_has 'separated:' && ! out_has 'isolated:' || failed=1
    done
done
printf 'unexamined dumps remain readable: '; cat "$T/peer/dumps/known.dump" || exit 1
[[ $failed == 0 ]]
'''
        result = subprocess.run(['bash'], input=HELPERS + '\n' + body, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT)
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
