import re
import shlex
import subprocess
import unittest
from pathlib import Path

ROOT = Path.cwd()
HELPERS = (ROOT / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
HELPERS = re.sub(r'^HERE=.*$', 'HERE=' + shlex.quote(str(ROOT / 'deploy')), HELPERS, flags=re.M)


class IsolationReviewRoundSix(unittest.TestCase):
    def test_complete_peer_configuration_is_required_for_separation(self):
        body = r'''
[[ $EUID -ne 0 ]] || exit 1
fixture
trap cleanup EXIT
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps" "$T/peer/"$'dumps\nreadable'
echo peer-secret > "$T/peer/secrets/.env"
echo peer-dump > "$T/peer/"$'dumps\nreadable/known.dump'
chmod 000 "$T/peer/secrets/.env" "$T/peer/volumes" "$T/peer/dumps"
failed=0
for case in embedded-newline extra-line; do
 if [[ $case == embedded-newline ]]; then
  peers="$T/peer/secrets/.env $T/peer/volumes $T/peer/"$'dumps\nreadable'
 else
  peers="$T/peer/secrets/.env $T/peer/volumes $T/peer/dumps"$'\n'" $T/peer/secrets/.env"
 fi
 printf 'configured %s value: %q\n' "$case" "$peers"
 for env in dev prod; do
  for args in --dry-run --check-isolation; do
   LOREM_PEER_PATHS="$peers" STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" standalone "$args"
   printf '%s %s %s rc=%s\n' "$case" "$env" "$args" "$rc"
   sed -n '/separated:/p; /isolated:/p' "$T/out"
   [[ $rc == 2 ]] && ! out_has 'separated:' && ! out_has 'isolated:' || failed=1
  done
 done
done
printf 'configured dumps remain readable: '; cat "$T/peer/"$'dumps\nreadable/known.dump' || exit 1
[[ $failed == 0 ]]
'''
        result = subprocess.run(['bash'], input=HELPERS + '\n' + body, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT)
        self.assertEqual(result.returncode, 0, result.stdout)


    def test_permission_checks_include_all_mode_bits(self):
        body = r"""
[[ $EUID -ne 0 ]] || exit 1
fixture
trap cleanup EXIT
failed=0
for file in "$T/secrets/.env" "$T/secrets/postgres.env" "$T/dumps"; do
 if [[ -d $file ]]; then expected=700; else expected=600; fi
 for prefix in 1 2 4; do
  mode=$prefix$expected
  chmod "$mode" "$file" || exit 1
  python3 - "$file" "$mode" <<'MODE' || exit 1
import os,sys
actual = os.stat(sys.argv[1]).st_mode & 0o7777
assert actual == int(sys.argv[2], 8), oct(actual)
print(os.path.basename(sys.argv[1]) + ': actual mode ' + format(actual, 'o'))
MODE
  for args in --dry-run --check-isolation; do
   standalone "$args"
   printf '%s mode=%s %s rc=%s\n' "${file##*/}" "$mode" "$args" "$rc"
   [[ $rc == 4 ]] || failed=1
  done
  chmod u-s,g-s,o-t "$file"
  chmod "$expected" "$file"
 done
done
[[ $failed == 0 ]]
"""
        result = subprocess.run(['bash'], input=HELPERS + '\n' + body, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT)
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
