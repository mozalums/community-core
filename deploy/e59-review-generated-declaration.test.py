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
for skin in plain project-interpolation pwd-shadow; do
  if [[ $skin == project-interpolation ]]; then
    printf '%s\n' 'CANDIDATE=${COMPOSE_PROJECT_NAME:+dev}' 'LOREM_ENVIRONMENT=${CANDIDATE:-production}' >> "$T/site-src/deploy/dev.env"
    g "$T/site-src" add deploy/dev.env
    g "$T/site-src" commit --quiet -m 'derive declaration from the generated compose project'
    g "$T/site-src" push --quiet origin main
    g "$T/host" pull --quiet --ff-only
  fi
  if [[ $skin == pwd-shadow ]]; then
    printf '%s\n' 'PWD=' 'CANDIDATE=${PWD:+dev}' 'LOREM_ENVIRONMENT=${CANDIDATE:-production}' >> "$T/site-src/deploy/dev.env"
    g "$T/site-src" add deploy/dev.env
    g "$T/site-src" commit --quiet -m 'an empty file-local PWD must not borrow the working directory'
    g "$T/site-src" push --quiet origin main
    g "$T/host" pull --quiet --ff-only
  fi
  printf 'LOREM_ENVIRONMENT=dev\nSKIN_DIR=..\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n' > "$T/host/core/deploy/deploy.env"
  (cd "$T/host/core" && LOREM_SECRETS_DIR="$T/secrets" docker compose --env-file ../deploy/dev.env --env-file "$T/secrets/.env" --env-file deploy/deploy.env config --quiet) || exit 2
  binary=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}' 2>/dev/null) || true
  query='{"services":{"declaration":{"image":"scratch","environment":{"LOREM_ENVIRONMENT":"${LOREM_ENVIRONMENT}"}}}}'
  effective=$(cd "$T/host/core" && env -i "$binary" --env-file "$T/host/deploy/dev.env" -f - config --format json <<<"$query" | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["declaration"]["environment"]["LOREM_ENVIRONMENT"])')
  [[ $skin == pwd-shadow || $effective == dev && $skin == plain || $effective == production && $skin == project-interpolation ]] || exit 2
  delivered=$(cd "$T/host/core" && LOREM_SECRETS_DIR="$T/secrets" docker compose --env-file ../deploy/dev.env --env-file "$T/secrets/.env" --env-file deploy/deploy.env --profile migrate config --format json | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; print(" ".join(s[k]["environment"]["LOREM_ENVIRONMENT"] for k in ("lorem-host","migrate")))')
  [[ $delivered == "$effective $effective" ]] || exit 2
  printf '%s: dotenv=%s; app and migrate=%s\n' "$skin" "$effective" "$delivered"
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
    if [[ $skin == plain ]]; then
      if ((rc == 0)); then ok "control: $action accepts dev settings"; else bad "control: $action accepts dev settings" "rc=$rc" "$(tail -6 "$T/out")"; fi
    elif ((rc != 0)) && ! grep -q -- '--profile migrate run' "$T/docker.log"; then
      ok "R5: $action refuses the $skin file (no file-local dev authority)"
    else
      bad "R5: $action refuses the $skin file (no file-local dev authority)" "rc=$rc; decoded LOREM_ENVIRONMENT=$effective; app and migrate=$delivered" "$(tail -6 "$T/out")" "$(grep -- '--profile migrate run' "$T/docker.log")"
    fi
  done
done
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
'''
env = {**os.environ, 'AUDIT_ROOT': str(root), 'LOREM_DOCKER_MODE': 'rootless'}
for key in ('SITE_GATE_PASSWORD', 'SKIN_DIR', 'COMPOSE_FILE', 'CANDIDATE'):
    env.pop(key, None)
with tempfile.TemporaryDirectory(prefix='e59-project-declaration-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env=env)
    raise SystemExit(result.returncode)
