from pathlib import Path
import os
import subprocess
import tempfile

root = Path.cwd()
site = next((p for p in (root / 'skin').iterdir() if (p / 'RUNBOOK.md').exists()), None)
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_SUT"')
### Every config query is read-only. YAML must resolve too: isolation reads it before JSON preflight.
old = r'[[ \$args != *" --format json "* ]] || exec'
assert old in fixture
fixture = fixture.replace(old, 'exec')
checks = r'''
fixture
trap cleanup EXIT
pinned --dry-run
if ((rc == 0)); then
  ok 'control: rootless production resolves real Compose and passes isolation'
else
  bad 'control: rootless production resolves real Compose and passes isolation' "rc=$rc" "$(tail -8 "$T/out")"
fi
cleanup
trap - EXIT

@DEV@

for recovery in rollback forward; do
  fixture
  trap cleanup EXIT
  printf 'COMPOSE_FILE=docker-compose.yml:../deploy/site.compose.yml\n' >> "$T/secrets/.env"
  mkdir -p "$T/site-src/deploy"
  printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' > "$T/site-src/deploy/site.compose.yml"
  g "$T/site-src" add deploy/site.compose.yml
  g "$T/site-src" commit --quiet -m 'valid mail configuration'
  g "$T/site-src" push --quiet origin main
  g "$T/host" pull --quiet --ff-only
  before=$(sha "$T/host")
  printf '%s\n' 'services:' '  lorem-host:' '    environment:' '      SMTP_HOST: ${E59_UNSET_RELAY:?relay is required}' > "$T/site-src/deploy/site.compose.yml"
  g "$T/site-src" add deploy/site.compose.yml
  g "$T/site-src" commit --quiet -m 'unresolvable target configuration'
  g "$T/site-src" push --quiet origin main
  # A target left on disk by a stopped deploy or a manual pull, both documented recovery cases.
  g "$T/host" pull --quiet --ff-only
  mkdir -p "$T/host/.git/lorem-deploy"
  printf '%s\n' "$before" > "$T/host/.git/lorem-deploy/prior-commit"
  if [[ $recovery == rollback ]]; then
    want=$before
    pinned --rollback
  else
    printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' > "$T/site-src/deploy/site.compose.yml"
    g "$T/site-src" add deploy/site.compose.yml
    g "$T/site-src" commit --quiet -m 'repair target configuration'
    g "$T/site-src" push --quiet origin main
    want=$(sha "$T/site-src")
    pinned
  fi
  if ((rc == 0)) && [[ $(sha "$T/host") == "$want" ]] && grep -q -- ' up -d' "$T/docker.log"; then
    ok "R4: real rootless isolation allows $recovery from an unresolvable checkout"
  else
    bad "R4: real rootless isolation allows $recovery from an unresolvable checkout" "rc=$rc; reached recovery target=$([[ $(sha "$T/host") == "$want" ]] && echo yes || echo no)" "$(tail -8 "$T/out")"
  fi
  cleanup
  trap - EXIT
done
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
'''
dev = r'''
fixture
trap cleanup EXIT
printf 'deploy/deploy.env\n' >> "$(g "$T/host/core" rev-parse --absolute-git-dir)/info/exclude"
printf 'LOREM_ENVIRONMENT=dev\nSKIN_DIR=..\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n' > "$T/host/core/deploy/deploy.env"
mkdir -p "$T/site-src/deploy"
cp "$AUDIT_SITE/deploy/dev.env" "$T/site-src/deploy/dev.env"
g "$T/site-src" add deploy/dev.env
g "$T/site-src" commit --quiet -m 'shipped dev settings'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
printf 'SESSION_SECRET=fixture-session\nPOSTGRES_PASSWORD=p\n' > "$T/secrets/.env"
### The documented inputs do resolve if both layers reach Compose.
(cd "$T/host/core" && LOREM_SECRETS_DIR="$T/secrets" docker compose --env-file ../deploy/dev.env --env-file "$T/secrets/.env" --env-file deploy/deploy.env config --quiet) || exit 2
for action in --dry-run --check-isolation; do
  STUB_GATE=1 pinned "$action"
  if ((rc == 0)); then
    ok "R5: rootless $action accepts tracked settings plus secrets only"
  else
    bad "R5: rootless $action accepts tracked settings plus secrets only" "rc=$rc" "$(tail -8 "$T/out")"
  fi
done
cleanup
trap - EXIT
'''
checks = checks.replace('@DEV@', dev if site else "printf 'skip R5: no community dev settings in this export\\n'\n")
env = {**os.environ, 'AUDIT_ROOT': str(root),
       'AUDIT_SUT': os.environ.get('AUDIT_DEPLOY_SH', str(root / 'deploy/deploy.sh'))}
env.pop('E59_UNSET_RELAY', None)
env.pop('SITE_GATE_PASSWORD', None)
env['LOREM_DOCKER_MODE'] = 'rootless'
if site:
    env['AUDIT_SITE'] = str(site)
with tempfile.TemporaryDirectory(prefix='e59-rootless-config-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env=env)
    raise SystemExit(result.returncode)
