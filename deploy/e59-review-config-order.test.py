from pathlib import Path
import os, subprocess, tempfile

root = Path.cwd()
site = next((p for p in (root / 'skin').iterdir() if (p / 'RUNBOOK.md').exists()), None)
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_ROOT/deploy/deploy.sh"')
checks = r'''

fixture
trap cleanup EXIT
printf 'deploy/deploy.env\n' >> "$T/alone/.git/info/exclude"
printf 'LOREM_ENVIRONMENT=dev\n' > "$T/alone/deploy/deploy.env"
for flag in --no-migrate --no-verify; do
  : > "$T/docker.log"
  standalone "$flag"
  phases=$(python3 - "$T/docker.log" <<'PHASES'
import sys
phases = []
for line in open(sys.argv[1]):
    if 'scripts/seed.ts' in line and '--reset' in line: phases.append('reset')
    elif ' --profile migrate run ' in line: phases.append('migrate')
    elif ' build ' in line: phases.append('build')
    elif ' up -d' in line: phases.append('start')
    elif 'printenv CORE_TAG' in line: phases.append('verify')
print(' '.join(phases))
PHASES
)
  if { ((rc != 0)) && [[ $phases != *reset* ]]; } ||
     { ((rc == 0)) && [[ $phases == 'migrate build start verify reset' ]]; }; then
    ok "R3: $flag refuses or preserves migrate, verify, reset order"
  else
    bad "R3: $flag refuses or preserves migrate, verify, reset order" "rc=$rc; phases=$phases"
  fi
done
cleanup
trap - EXIT

@R5@
fixture
trap cleanup EXIT
printf 'MAIL_TRANSPORT=smtp\nCAPTURE_RELAY=mailpit\nSMTP_HOST=${CAPTURE_RELAY}\n' >> "$T/secrets/.env"
printf 'services:\n  app:\n    image: busybox:1.37\n    env_file: %s\n' "$T/secrets/.env" > "$T/effective.yml"
effective=$(docker compose --env-file "$T/secrets/.env" -f "$T/effective.yml" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["app"]["environment"]["SMTP_HOST"])')
[[ $effective == mailpit ]] || { echo "invalid fixture: SMTP_HOST=$effective"; exit 2; }
pinned --dry-run
if ((rc != 0)); then
  ok 'R4: production refuses the SMTP_HOST that Compose resolves to Mailpit'
else
  bad 'R4: production refuses the SMTP_HOST that Compose resolves to Mailpit' "rc=$rc; effective SMTP_HOST=$effective"
fi
cleanup
trap - EXIT
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))

'''
# The R5 check reads the community skin's tracked dev settings. Core's export
# carries only skin/default and no such file, so there it is skipped by name
# while the R3 and R4 checks still run.
r5 = r'''
fixture
trap cleanup EXIT
printf 'deploy/deploy.env\n' >> "$(g "$T/host/core" rev-parse --absolute-git-dir)/info/exclude"
printf 'LOREM_ENVIRONMENT=dev\nSKIN_DIR=..\nCOMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml\n' > "$T/host/core/deploy/deploy.env"
mkdir -p "$T/site-src/deploy"
cp "$AUDIT_SITE/deploy/dev.env" "$T/site-src/deploy/dev.env"
g "$T/site-src" add deploy/dev.env
g "$T/site-src" commit --quiet -m 'tracked settings'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
printf 'SESSION_SECRET=fixture-session\nPOSTGRES_PASSWORD=p\n' > "$T/secrets/.env"
STUB_GATE=1 pinned --dry-run
if ((rc == 0)); then
  ok 'R5: the shipped dev settings work with a secrets-only account .env'
else
  bad 'R5: the shipped dev settings work with a secrets-only account .env' "rc=$rc" "$(tail -5 "$T/out")"
fi
cleanup
trap - EXIT
'''
if site is None:
    r5 = "\nprintf 'skip R5: no community skin ships deploy/dev.env\\n'\n"
checks = checks.replace('\n@R5@', r5)
env = {**os.environ, 'AUDIT_ROOT': str(root)}
if site is not None:
    env['AUDIT_SITE'] = str(site)
with tempfile.TemporaryDirectory(prefix='e59-deploy-gaps-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env=env)
    raise SystemExit(result.returncode)
