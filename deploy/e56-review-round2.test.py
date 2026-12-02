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


class IsolationReviewRoundTwo(unittest.TestCase):
    def test_peer_list_must_cover_all_three_resources(self):
        rc, out = run(r'''
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo peer-secret > "$T/peer/secrets/.env"
echo peer-dump > "$T/peer/dumps/known.dump"
chmod 000 "$T/peer/secrets/.env"
failed=0
for args in --dry-run --check-isolation; do
    for peers in "$T/peer/secrets/.env" "$T/peer/secrets/.env $T/peer/secrets/.env $T/peer/secrets/.env"; do
        LOREM_PEER_PATHS="$peers" standalone "$args"
        printf '%s incomplete/duplicate peer list rc=%s\n' "$args" "$rc"
        sed -n '/separated:/p; /isolated:/p' "$T/out"
        [[ $rc == 2 ]] && ! out_has 'isolated:' && ! out_has 'separated:' || failed=1
    done
done
printf 'unexamined dump: '; cat "$T/peer/dumps/known.dump" || exit 1
[[ $failed == 0 ]]
''')
        self.assertEqual(rc, 0, out)

    def test_searchable_peer_directories_do_not_prove_isolation(self):
        rc, out = run(r'''
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo peer-secret > "$T/peer/secrets/.env"
echo volume-data > "$T/peer/volumes/known.data"
echo peer-dump > "$T/peer/dumps/known.dump"
chmod 000 "$T/peer/secrets/.env"
chmod 100 "$T/peer/volumes" "$T/peer/dumps"
[[ ! -r $T/peer/volumes && -x $T/peer/volumes && ! -r $T/peer/dumps && -x $T/peer/dumps ]] || exit 1
failed=0
for args in --dry-run --check-isolation; do
    LOREM_PEER_PATHS="$T/peer/secrets/.env $T/peer/volumes $T/peer/dumps" standalone "$args"
    printf '%s searchable peer directories rc=%s\n' "$args" "$rc"
    sed -n '/separated:/p; /isolated:/p' "$T/out"
    [[ $rc == 2 ]] && ! out_has 'isolated:' && ! out_has 'separated:' || failed=1
done
printf 'volume: '; cat "$T/peer/volumes/known.data" || exit 1
printf 'dump: '; cat "$T/peer/dumps/known.dump" || exit 1
[[ $failed == 0 ]]
''')
        self.assertEqual(rc, 0, out)

    def test_each_secrets_file_requires_mode_600(self):
        rc, out = run(r'''
failed=0
for file in "$T/secrets/.env" "$T/secrets/postgres.env"; do
    chmod 700 "$file"
    standalone --dry-run
    printf '%s mode=700 deploy rc=%s\n' "${file##*/}" "$rc"
    [[ $rc == 4 ]] || failed=1
    chmod 600 "$file"
done
[[ $failed == 0 ]]
''')
        self.assertEqual(rc, 0, out)

    def test_pinned_dump_check_uses_the_compose_bind_path(self):
        rc, out = run(r'''
mkdir -m 755 "$T/host/dumps"
echo /dumps >> "$T/host/.git/info/exclude"
LOREM_BACKUP_DIR=../dumps pinned --dry-run
printf 'pinned deploy with ../dumps rc=%s\n' "$rc"
printf 'checked directory: '; ls -ld "$T/dumps"
printf 'Compose bind directory: '; ls -ld "$T/host/dumps"
[[ $rc == 4 ]]
''')
        self.assertEqual(rc, 0, out)


if __name__ == '__main__':
    unittest.main()
