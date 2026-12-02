from pathlib import Path
import os
import subprocess
import tempfile

root = Path.cwd()
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_ROOT/deploy/deploy.sh"')
checks = r"""
fixture
trap cleanup EXIT
printf 'COMPOSE_FILE=docker-compose.yml:../deploy/site.compose.yml\n' >> "$T/secrets/.env"
mkdir -p "$T/site-src/deploy"
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' > "$T/site-src/deploy/site.compose.yml"
g "$T/site-src" add deploy/site.compose.yml
g "$T/site-src" commit --quiet -m 'site mail configuration'
g "$T/site-src" push --quiet origin main
g "$T/host" pull --quiet --ff-only
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: mailpit\n' > "$T/site-src/deploy/site.compose.yml"
g "$T/site-src" add deploy/site.compose.yml
g "$T/site-src" commit --quiet -m 'mail host changes in deploy target'
g "$T/site-src" push --quiet origin main
pinned
effective=$(cd "$T/host/core" && LOREM_SECRETS_DIR="$T/secrets" docker compose --env-file "$T/secrets/.env" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["lorem-host"]["environment"]["SMTP_HOST"])')
if ((rc == 4)) && out_has "SMTP_HOST resolves to the dev capture inbox" && ! grep -q -- '--profile migrate run' "$T/docker.log"; then
  ok 'R4: production refuses the Mailpit configuration fetched by this deploy before migration or restart'
else
  bad 'R4: production refuses the Mailpit configuration fetched by this deploy before migration or restart' "rc=$rc; deployed SMTP_HOST=$effective" "$(grep -E ' --profile migrate run | up -d' "$T/docker.log")"
fi
cleanup
trap - EXIT
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
"""
with tempfile.TemporaryDirectory(prefix='e59-target-config-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env={**os.environ, 'AUDIT_ROOT': str(root)})
    raise SystemExit(result.returncode)
