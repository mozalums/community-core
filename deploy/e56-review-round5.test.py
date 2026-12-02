import re
import shlex
import subprocess
import unittest
from pathlib import Path

ROOT = Path.cwd()
HELPERS = (ROOT / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
HELPERS = re.sub(r'^HERE=.*$', 'HERE=' + shlex.quote(str(ROOT / 'deploy')), HELPERS, flags=re.M)


class IsolationReviewRoundFive(unittest.TestCase):
    def test_complete_symlink_target_is_required_for_peer_identity(self):
        body = r'''
[[ $EUID -ne 0 ]] || exit 1
fixture
trap cleanup EXIT
mkdir -p "$T/peer/secrets" "$T/peer/home/volumes" "$T/peer/dumps" "$T/peer/home/"$'sub\n'
echo peer-secret > "$T/peer/secrets/.env"
echo peer-dump > "$T/peer/dumps/known.dump"
ln -s "$T/peer/home/"$'sub\n/../volumes' "$T/peer/alias"
python3 - "$T/peer/home/volumes" "$T/peer/alias" <<'SAME'
import os,sys
assert os.path.samefile(*sys.argv[1:])
print('both entries name the same volumes directory')
print('visible symlink target:',repr(os.readlink(sys.argv[2])))
SAME
chmod 000 "$T/peer/secrets/.env" "$T/peer/home"
failed=0
for env in dev prod; do
 for args in --dry-run --check-isolation; do
  LOREM_PEER_PATHS="$T/peer/secrets/.env $T/peer/home/volumes $T/peer/alias" \
    STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" standalone "$args"
  printf '%s %s rc=%s\n' "$env" "$args" "$rc"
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
