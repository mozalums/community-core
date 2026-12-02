# E59 R5: the tracked dev layer is the file compose's overlay consumes, for every
# SKIN_DIR spelling compose accepts (quoted, interpolated, set only in the
# account .env with an inline comment), and a layer that would itself move
# SKIN_DIR is refused. Built on deploy/e59-review-settings-selector.test.py's fixture.
from pathlib import Path
import os
import subprocess
import tempfile

root = Path.cwd()
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_ROOT/deploy/deploy.sh"')
old = r'[[ \$args != *" --format json "* ]] || exec'
assert old in fixture
fixture = fixture.replace(old, 'exec')
old = 'cp "$SUT" "$T/core-src/deploy/deploy.sh"'
assert old in fixture
fixture = fixture.replace(old, old + '\n\tcp "$AUDIT_ROOT/deploy/run.sh" "$T/core-src/deploy/run.sh"\n\tmkdir -p "$T/core-src/scripts"\n\tcp "$AUDIT_ROOT/scripts/seed.ts" "$T/core-src/scripts/seed.ts"')
old = 'args=" \\$* "\ncase'
assert old in fixture
fixture = fixture.replace(old, r'''args=" \$* "
if [[ \$args == *" --profile migrate run "* ]]; then
  prefix=()
  for arg; do
    [[ \$arg == run ]] && break
    prefix+=("\$arg")
  done
  "$real_docker" "\${prefix[@]}" config --quiet || exit \$?
fi
case''')
checks = r'''
fixture
trap cleanup EXIT
printf 'deploy/deploy.env\n' >> "$(g "$T/host/core" rev-parse --absolute-git-dir)/info/exclude"
mkdir -p "$T/site-src/deploy"
cat > "$T/site-src/deploy/dev.env" <<'DEV'
LOREM_ENVIRONMENT=dev
ORIGIN=https://dev.example.test
PUBLIC_BASE_DOMAIN=example.test
POSTGRES_USER=lorem
POSTGRES_DATABASE=lorem
SITE_GATE=password
SITE_GATE_PASSWORD=tester
MAIL_TRANSPORT=smtp
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_USER=dev
SMTP_PASSWORD=dev
ADMIN_SUBJECTS=email:admin@example.test
DEV
g "$T/site-src" add deploy/dev.env
g "$T/site-src" commit --quiet -m 'tracked dev settings'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
printf 'SESSION_SECRET=fixture-session\nPOSTGRES_PASSWORD=p\n' > "$T/secrets/.env"
write_case() {
  local head='LOREM_ENVIRONMENT=dev\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n'
  printf 'SESSION_SECRET=fixture-session\nPOSTGRES_PASSWORD=p\n' > "$T/secrets/.env"
  rm -rf "$T/host/core/skin/default/deploy"
  case $1 in
    DQ) printf "${head}SKIN_DIR=\"..\"\n" ;;
    INTERP) printf "${head}"'SITE=..\nSKIN_DIR=${SITE}\n' ;;
    SECRETS) printf "${head}"; printf 'SKIN_DIR=.. # site root\n' >> "$T/secrets/.env" ;;
    DEVMOVES) printf "${head}"
      mkdir -p "$T/host/core/skin/default/deploy"
      { cat "$T/host/deploy/dev.env"; echo 'SKIN_DIR=..'; } > "$T/host/core/skin/default/deploy/dev.env" ;;
  esac > "$T/host/core/deploy/deploy.env"
}
for skin in DQ INTERP SECRETS DEVMOVES; do
  write_case $skin
  if [[ $skin == DEVMOVES ]]; then
    STUB_GATE=1 pinned --check-isolation
    if ((rc != 0)) && grep -q 'changes the SKIN_DIR compose resolves' "$T/out"; then ok "R5: check-isolation refuses a dev layer that moves SKIN_DIR"; else bad "R5: check-isolation refuses a dev layer that moves SKIN_DIR" "rc=$rc" "$(tail -4 "$T/out")"; fi
    : > "$T/docker.log"
    PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" bash "$T/host/core/deploy/run.sh" seed --reset > "$T/out" 2>&1; rc=$?
    if ((rc != 0)) && grep -q 'changes the SKIN_DIR compose resolves' "$T/out" && ! grep -q ' run ' "$T/docker.log"; then ok "R5: manual-reset refuses a dev layer that moves SKIN_DIR"; else bad "R5: manual-reset refuses a dev layer that moves SKIN_DIR" "rc=$rc" "$(tail -4 "$T/out")"; fi
    continue
  fi
  for action in deploy dry-run check-isolation manual-reset; do
    : > "$T/docker.log"
    case "$action" in
      deploy) STUB_GATE=1 pinned ;;
      dry-run) STUB_GATE=1 pinned --dry-run ;;
      check-isolation) STUB_GATE=1 pinned --check-isolation ;;
      manual-reset)
        PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" bash "$T/host/core/deploy/run.sh" seed --reset > "$T/out" 2>&1
        rc=$?
        ;;
    esac
    if ((rc == 0)) && grep -Eq -- '--env-file [^ ]*\.\./deploy/dev.env --env-file' "$T/docker.log"; then
      ok "R5: $action loads the dev layer with SKIN_DIR=$skin"
    else
      bad "R5: $action loads the dev layer with SKIN_DIR=$skin" "rc=$rc; loaded dev layer=$(grep -q '/deploy/dev.env --env-file' "$T/docker.log" && echo yes || echo no)" "$(tail -6 "$T/out")"
    fi
  done
done
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
'''
env = {**os.environ, 'AUDIT_ROOT': str(root), 'LOREM_DOCKER_MODE': 'rootless'}
for key in ('SITE_GATE_PASSWORD', 'SKIN_DIR', 'COMPOSE_FILE'):
    env.pop(key, None)
with tempfile.TemporaryDirectory(prefix='e59-settings-selector-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env=env)
    raise SystemExit(result.returncode)
