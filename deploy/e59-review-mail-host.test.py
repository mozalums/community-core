from pathlib import Path
import os, subprocess, tempfile

root = Path.cwd()
fixture = (root / 'deploy/deploy.test.sh').read_text().split('# ----------------------------------------------------------------- layout ----')[0]
fixture = fixture.replace('readonly HERE SUT="$HERE/deploy.sh"', 'readonly HERE SUT="$AUDIT_ROOT/deploy/deploy.sh"')
checks = r"""
fixture
trap cleanup EXIT
printf '%s\n' 'MAIL_TRANSPORT=smtp' 'SMTP_HOST="\tmailpit"' >> "$T/secrets/.env"
printf 'services:\n  app:\n    image: busybox:1.37\n    env_file: %s\n' "$T/secrets/.env" > "$T/effective.yml"
effective=$(docker compose --env-file "$T/secrets/.env" -f "$T/effective.yml" config --format json | node --import tsx --input-type=module -e '
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { smtpConfig } from "./src/lib/server/smtp.ts";
const env = JSON.parse(readFileSync(0, "utf8")).services.app.environment;
const host = smtpConfig({...env, SMTP_USER: "fixture", SMTP_PASSWORD: "fixture"}).host;
assert.equal(host, "mailpit");
console.log(JSON.stringify(env.SMTP_HOST) + "; smtpConfig host=" + host);
')
pinned --dry-run
if ((rc != 0)); then
  ok 'R4: production refuses the effective SMTP host after the SMTP client trims it'
else
  bad 'R4: production refuses the effective SMTP host after the SMTP client trims it' "rc=$rc; effective SMTP_HOST=$effective"
fi
cleanup
trap - EXIT
printf '%s passed, %s failed\n' "$pass" "$fail"
((fail == 0))
"""
with tempfile.TemporaryDirectory(prefix='e59-deploy-gaps-') as scratch:
    test = Path(scratch) / 'review.test.sh'
    test.write_text(fixture + checks)
    result = subprocess.run(['bash', str(test)], env={**os.environ, 'AUDIT_ROOT': str(root)})
    raise SystemExit(result.returncode)
