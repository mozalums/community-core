# E59 R5: a tracked dev settings file authorizes itself by the LOREM_ENVIRONMENT
# compose's env_file reader decodes from that file alone, at every entry point
# that loads it (deploy, --check-isolation, run.sh seed --reset): export,
# quoting, inline comments, the colon form and last-assignment-wins decide it,
# and a dev value in the account .env cannot fill a bare key or an
# interpolation, and neither can the working directory or project name compose
# generates. Built on deploy/e59-review-dev-declaration.test.py's fixture.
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
# Rootless deploys export the daemon's address, so a file can test for it.
export DOCKER_HOST="unix://$T/run/docker.sock"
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
# Each case: the declaration lines the tracked file ends with, whether every
# entry point must accept it, and the host .env line that tries to mask it.
# Nothing outside the file may decide it, including what docker needs to run.
cases=(
  "plain|LOREM_ENVIRONMENT=dev|accept"
  "export-quoted|export LOREM_ENVIRONMENT=\"dev\"|accept"
  "single-quoted-comment|LOREM_ENVIRONMENT='dev' # tester|accept"
  "colon-form|LOREM_ENVIRONMENT: dev|accept"
  "export-override|export LOREM_ENVIRONMENT=production|refuse"
  "quoted-override|LOREM_ENVIRONMENT=\"production\"|refuse"
  "colon-override|LOREM_ENVIRONMENT: production|refuse"
  "bare-key|LOREM_ENVIRONMENT|refuse"
  "host-interpolation|LOREM_ENVIRONMENT=\${HOST_DECLARATION}|refuse"
  "file-intermediate|CANDIDATE=dev\\nLOREM_ENVIRONMENT=\${CANDIDATE}|accept"
  "docker-host-intermediate|CANDIDATE=\${DOCKER_HOST:+dev}\\nLOREM_ENVIRONMENT=\${CANDIDATE:-production}|refuse"
  "path-intermediate|CANDIDATE=\${PATH:+dev}\\nLOREM_ENVIRONMENT=\${CANDIDATE:-production}|refuse"
  "home-intermediate|CANDIDATE=\${HOME:+dev}\\nLOREM_ENVIRONMENT=\${CANDIDATE:-production}|refuse"
  "runtime-dir-intermediate|CANDIDATE=\${XDG_RUNTIME_DIR:+dev}\\nLOREM_ENVIRONMENT=\${CANDIDATE:-production}|refuse"
  "plugin-socket|LOREM_ENVIRONMENT=\${DOCKER_CLI_PLUGIN_SOCKET:+dev}|refuse"
  "pwd-set-test|CANDIDATE=\${PWD+dev}\\nLOREM_ENVIRONMENT=\${CANDIDATE:-production}|refuse"
  "project-name|LOREM_ENVIRONMENT=\${COMPOSE_PROJECT_NAME:+dev}|refuse"
)
base=$(sed '/LOREM_ENVIRONMENT/d' "$T/site-src/deploy/dev.env")
for entry in "${cases[@]}"; do
  IFS='|' read -r name lines expect <<<"$entry"
  { printf '%s\n' "$base"; [[ $expect == refuse && $name != bare-key && $name != host-interpolation ]] && printf 'LOREM_ENVIRONMENT=dev\n'; printf '%b\n' "$lines"; } > "$T/site-src/deploy/dev.env"
  g "$T/site-src" add deploy/dev.env
  g "$T/site-src" commit --quiet --allow-empty -m "declaration: $name"
  g "$T/site-src" push --quiet origin main
  g "$T/host" pull --quiet --ff-only
  printf 'SESSION_SECRET=fixture-session\nPOSTGRES_PASSWORD=p\nLOREM_ENVIRONMENT=dev\nHOST_DECLARATION=dev\n' > "$T/secrets/.env"
  printf 'LOREM_ENVIRONMENT=dev\nSKIN_DIR=..\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n' > "$T/host/core/deploy/deploy.env"
  for action in deploy check-isolation manual-reset; do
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
    if [[ $expect == accept ]]; then
      if ((rc == 0)); then ok "$name: $action accepts the file"; else bad "$name: $action accepts the file" "rc=$rc" "$(tail -6 "$T/out")"; fi
    elif ((rc != 0)) && ! grep -q -- '--profile migrate run' "$T/docker.log"; then
      ok "$name: $action refuses the file"
    else
      bad "$name: $action refuses the file" "rc=$rc" "$(tail -6 "$T/out")" "$(grep -- '--profile migrate run' "$T/docker.log")"
    fi
  done
done
# Compose adds the working directory and the project name it infers from it to
# every scope it decodes in, so the same bytes are judged from a checkout named
# dev and one named production, by each script's own copy of the check.
mkdir -p "$T/cwd/dev" "$T/cwd/production"
for script in deploy run; do
  sed -n '/^compose_binary() {/,/^}/p;/^readonly DECLARATION_PY=/,/^}/p' "$AUDIT_ROOT/deploy/$script.sh" > "$T/declaration.sh"
  for entry in 'project-only|LOREM_ENVIRONMENT=${COMPOSE_PROJECT_NAME}|.' 'project-default|CANDIDATE=dev\nLOREM_ENVIRONMENT=${COMPOSE_PROJECT_NAME:-${CANDIDATE}}|dev.' 'pwd-default|CANDIDATE=dev\nLOREM_ENVIRONMENT=${PWD:-${CANDIDATE}}|dev.'; do
    IFS='|' read -r name lines expect <<<"$entry"
    printf '%b\n' "$lines" > "$T/cwd/scope.env"
    verdicts=''
    for dir in dev production; do
      verdicts+=" $(cd "$T/cwd/$dir" && source "$T/declaration.sh" && file_declaration "$T/cwd/scope.env")"
    done
    if [[ $verdicts == " $expect $expect" ]]; then ok "$name: $script.sh decodes the same declaration from any checkout"; else bad "$name: $script.sh decodes the same declaration from any checkout" "got:$verdicts want: $expect"; fi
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
