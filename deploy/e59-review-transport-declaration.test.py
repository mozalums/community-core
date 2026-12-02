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
for skin in plain transport-interpolation; do
  if [[ $skin == transport-interpolation ]]; then
    printf '%s\n' 'CANDIDATE=${DOCKER_HOST:+dev}' 'LOREM_ENVIRONMENT=${CANDIDATE:-production}' >> "$T/site-src/deploy/dev.env"
    g "$T/site-src" add deploy/dev.env
    g "$T/site-src" commit --quiet -m 'derive declaration from the docker transport environment'
    g "$T/site-src" push --quiet origin main
    g "$T/host" pull --quiet --ff-only
  fi
  printf 'LOREM_ENVIRONMENT=dev\nSKIN_DIR=..\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n' > "$T/host/core/deploy/deploy.env"
  (cd "$T/host/core" && LOREM_SECRETS_DIR="$T/secrets" docker compose --env-file ../deploy/dev.env --env-file "$T/secrets/.env" --env-file deploy/deploy.env config --quiet) || exit 2
  query=$(python3 -c 'import json,sys; print(json.dumps({"services":{"declaration":{"image":"scratch","env_file":[sys.argv[1]]}}}))' "$T/host/deploy/dev.env")
  effective=$(cd "$T/host/core" && env -u DOCKER_HOST docker compose --env-file /dev/null -f - config --format json <<<"$query" | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["declaration"]["environment"]["LOREM_ENVIRONMENT"])')
  [[ $effective == dev && $skin == plain || $effective == production && $skin == transport-interpolation ]] || exit 2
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
      ok "R5: $action refuses a tracked file whose effective declaration is $effective"
    else
      bad "R5: $action refuses a tracked file whose effective declaration is $effective" "rc=$rc; effective LOREM_ENVIRONMENT=$effective" "$(tail -6 "$T/out")" "$(grep -- '--profile migrate run' "$T/docker.log")"
    fi
  done
done
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
'''
env = {**os.environ, 'AUDIT_ROOT': str(root), 'LOREM_DOCKER_MODE': 'rootless'}
for key in ('SITE_GATE_PASSWORD', 'SKIN_DIR', 'COMPOSE_FILE', 'CANDIDATE'):
    env.pop(key, None)
with tempfile.TemporaryDirectory(prefix='e59-transport-declaration-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env=env)
    raise SystemExit(result.returncode)
