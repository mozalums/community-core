from pathlib import Path
import os, shutil, subprocess, tempfile

root = Path.cwd()
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('args=" \\$* "\ncase', 'args=" \\$* "\nif [[ \\$args == *" --profile migrate run "* && \\$args != *" scripts/seed.ts "* ]]; then exit \\${STUB_MIGRATE_RC:-0}; fi\ncase')
fixture = fixture.replace('cp "$SUT" "$T/core-src/deploy/deploy.sh"', 'cp "$SUT" "$T/core-src/deploy/deploy.sh"\n\tcp "$AUDIT_ROOT/deploy/run.sh" "$T/core-src/deploy/run.sh"\n\tmkdir -p "$T/core-src/scripts"\n\tcp "$AUDIT_ROOT/scripts/seed.ts" "$T/core-src/scripts/seed.ts"')
checks = r'''
fixture
trap cleanup EXIT
printf 'deploy/deploy.env\n' >> "$T/alone/.git/info/exclude"
printf 'LOREM_ENVIRONMENT=dev\n' > "$T/alone/deploy/deploy.env"
standalone
phases=$(python3 - "$T/docker.log" <<'PHASES'
import sys
p=[]
for line in open(sys.argv[1]):
    if 'scripts/seed.ts' in line and '--reset' in line: p.append('reset')
    elif ' --profile migrate run ' in line: p.append('migrate')
    elif ' build ' in line: p.append('build')
    elif ' up -d' in line: p.append('start')
    elif 'printenv CORE_TAG' in line: p.append('verify')
print(' '.join(p))
PHASES
)
if ((rc == 0)) && [[ "$phases" == 'migrate build start verify reset' ]]; then
  ok 'R3: a dev deploy migrates, verifies, then resets'
else
  bad 'R3: a dev deploy migrates, verifies, then resets' "rc=$rc phases=$phases"
fi
: > "$T/docker.log"
STUB_MIGRATE_RC=42 standalone
if ((rc == 5)) && ! grep -q -- '--reset' "$T/docker.log"; then
  ok 'R3: a failed migration stops before reset'
else
  bad 'R3: a failed migration stops before reset' "rc=$rc" "$(cat "$T/docker.log")"
fi
: > "$T/docker.log"
STUB_CORE_TAG=wrong standalone
if ((rc == 7)) && ! grep -q -- '--reset' "$T/docker.log"; then
  ok 'R3: failed verification stops before reset'
else
  bad 'R3: failed verification stops before reset' "rc=$rc"
fi
printf 'LOREM_ENVIRONMENT=production\n' > "$T/alone/deploy/deploy.env"
: > "$T/docker.log"
standalone
if ((rc == 0)) && ! grep -q -- '--reset' "$T/docker.log"; then
  ok 'R3: a production deploy never resets'
else
  bad 'R3: a production deploy never resets' "rc=$rc"
fi
printf 'MAIL_TRANSPORT=smtp\nSMTP_HOST=mailpit\n' >> "$T/secrets/.env"
: > "$T/docker.log"
standalone --dry-run
if ((rc != 0)); then
  ok 'R4: production rejects the Mailpit SMTP host'
else
  bad 'R4: production rejects the Mailpit SMTP host' "expected refusal, got rc=$rc"
fi
cleanup
trap - EXIT

fixture
trap cleanup EXIT
mkdir -p "$T/site-src/deploy"
printf 'LOREM_ENVIRONMENT=production\nSITE_GATE=password\nSITE_GATE_PASSWORD=tester-only\n' > "$T/site-src/deploy/dev.env"
g "$T/site-src" add deploy/dev.env
g "$T/site-src" commit --quiet -m 'dev settings with invalid environment'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
printf 'deploy/deploy.env\n' >> "$(g "$T/host/core" rev-parse --absolute-git-dir)/info/exclude"
printf 'LOREM_ENVIRONMENT=dev\n' > "$T/host/core/deploy/deploy.env"
pinned --dry-run
if ((rc != 0)); then
  ok 'R5: a dev deploy refuses tracked settings that declare production'
else
  bad 'R5: a dev deploy refuses tracked settings that declare production' "expected refusal, got rc=$rc"
fi
cleanup
trap - EXIT
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
'''
with tempfile.TemporaryDirectory(prefix='e59-deploy-review-') as scratch:
    d=Path(scratch)
    shutil.copy2(root/'deploy/deploy.sh', d/'deploy.sh')
    (d/'review.test.sh').write_text(fixture+checks)
    env={**os.environ, 'AUDIT_ROOT':str(root)}
    result=subprocess.run(['bash',str(d/'review.test.sh')], env=env)
    raise SystemExit(result.returncode)
