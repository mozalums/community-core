from pathlib import Path
import os
import subprocess
import tempfile

root = Path.cwd()
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_ROOT/deploy/deploy.sh"')
checks = r"""
for recovery in rollback forward; do
fixture
trap cleanup EXIT
printf 'COMPOSE_FILE=docker-compose.yml:../deploy/site.compose.yml\n' >> "$T/secrets/.env"
mkdir -p "$T/site-src/deploy"
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' > "$T/site-src/deploy/site.compose.yml"
g "$T/site-src" add deploy/site.compose.yml
g "$T/site-src" commit --quiet -m 'working mail configuration'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
before=$(sha "$T/host")
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: mailpit\n' > "$T/site-src/deploy/site.compose.yml"
g "$T/site-src" add deploy/site.compose.yml
g "$T/site-src" commit --quiet -m 'invalid target configuration'
g "$T/site-src" push --quiet origin main
pinned
if ((rc == 4)) && out_has 'SMTP_HOST resolves to the dev capture inbox' && ! grep -q -- '--profile migrate run' "$T/docker.log"; then
  ok 'R4: invalid target is refused before migration'
else
  bad 'R4: invalid target is refused before migration' "rc=$rc" "$(tail -8 "$T/out")"
fi
if [[ $recovery == rollback ]]; then
  if [[ $(sha "$T/host") == "$before" ]]; then
    ok 'R4: a rejected target restored its valid predecessor'
  else
    : > "$T/docker.log"
    pinned --rollback
    if ((rc == 0)) && [[ $(sha "$T/host") == "$before" ]] && grep -q -- ' up -d' "$T/docker.log"; then
      ok 'R4: rollback can recover from a rejected target to its valid predecessor'
    else
      bad 'R4: rollback can recover from a rejected target to its valid predecessor' "rc=$rc; restored predecessor=$([[ $(sha "$T/host") == "$before" ]] && echo yes || echo no)" "$(tail -8 "$T/out")"
    fi
  fi
else
  printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' > "$T/site-src/deploy/site.compose.yml"
  g "$T/site-src" add deploy/site.compose.yml
  g "$T/site-src" commit --quiet -m 'repair mail configuration'
  g "$T/site-src" push --quiet origin main
  repaired=$(sha "$T/site-src")
  : > "$T/docker.log"
  pinned
  if ((rc == 0)) && [[ $(sha "$T/host") == "$repaired" ]] && grep -q -- ' up -d' "$T/docker.log"; then
    ok 'R4: a later valid target can deploy after a rejected target'
  else
    bad 'R4: a later valid target can deploy after a rejected target' "rc=$rc; deployed repaired target=$([[ $(sha "$T/host") == "$repaired" ]] && echo yes || echo no)" "$(tail -8 "$T/out")"
  fi
fi
cleanup
trap - EXIT
done
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
"""
with tempfile.TemporaryDirectory(prefix='e59-config-recovery-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env={**os.environ, 'AUDIT_ROOT': str(root)})
    raise SystemExit(result.returncode)
