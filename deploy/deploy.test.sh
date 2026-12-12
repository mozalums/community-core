#!/usr/bin/env bash
#
# Drives deploy/deploy.sh through both layouts against real git repositories in
# a scratch directory, with docker and curl stubbed. Git is the part worth not
# stubbing: every decision the layout changes is a question asked of git
# (which repository is the superproject, which core commit a site commit
# records, what a tag points at, whether a submodule moved), and a stub would
# answer whatever the test assumed.
#
# Each fixture: a core origin with tagged releases, a site origin that pins core
# as a submodule at `core`, and a host clone of each (pinned and standalone).

set -uo pipefail

HERE=$(cd -- "${BASH_SOURCE[0]%/*}" && pwd) || exit 1
readonly HERE SUT="$HERE/deploy.sh"

pass=0 fail=0

# Nothing from the user's git config reaches the fixtures: a global hook, a
# signing key or a default branch name would change what the repositories hold.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
# Submodules over a local path are refused by default since git 2.38.1.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
export NO_COLOR=1 LOREM_HEALTH_TIMEOUT=3

ok() {
	printf 'ok   %s\n' "$1"
	pass=$((pass + 1))
}
bad() {
	printf 'FAIL %s\n' "$1"
	shift
	for line in "$@"; do printf '       %s\n' "$line"; done
	fail=$((fail + 1))
}

g() { git -C "$@"; }

commit_core() {
	local msg=$1 tag=${2:-}
	g "$T/core-src" add -A
	g "$T/core-src" commit --quiet -m "$msg"
	[[ -z $tag ]] || g "$T/core-src" tag "$tag"
	g "$T/core-src" push --quiet --tags origin main
}

pin() {
	local ref=$1
	g "$T/site-src/core" fetch --quiet --tags origin
	g "$T/site-src/core" checkout --quiet "$ref"
	g "$T/site-src" add core
	g "$T/site-src" commit --quiet -m "pin core at $ref"
	g "$T/site-src" push --quiet origin main
}

stubs() {
	mkdir -p "$T/bin"
	# deploy.sh's checks read what compose resolves for the containers, so that
	# one question goes to real compose, over the real compose files: a stub
	# would answer with whatever spelling the test assumed. It reads files only.
	local real_docker
	real_docker=$(command -v docker) || {
		echo 'deploy.test.sh needs docker with the compose plugin on PATH.' >&2
		exit 2
	}
	# A build records the two values it was given; exec answers with them, as a
	# container built from that image would, unless STUB_CORE_TAG overrides.
	cat >"$T/bin/docker" <<STUB
#!/usr/bin/env bash
echo "docker \$*" >>"$T/docker.log"
echo "\${DOCKER_HOST:--} \$*" >>"$T/docker-host.log"
case "\$1" in
	info)
		[[ " \$* " != *ClientInfo* ]] || exec "$real_docker" "\$@"
		[[ -z \${STUB_DAEMON_ROOT_ONLY:-} || -n \${STUB_UNDER_SUDO:-} ]] || exit 1
		[[ " \$* " != *" --format "* ]] || echo "name=seccomp,profile=builtin \${STUB_ROOTLESS-name=rootless}"; exit 0 ;;
	ps)
		[[ -z \${STUB_PS_RC:-} ]] || { echo 'Cannot connect to the Docker daemon' >&2; exit \$STUB_PS_RC; }
		[[ -z \${STUB_PS:-} ]] || printf '%s\\n' "\$STUB_PS"; exit 0 ;;
	compose) ;;
	*) exit 0 ;;
esac
args=" \$* "
case "\$args" in
	*" config "*)
		[[ -z \${STUB_CONFIG_RC:-} ]] || exit \$STUB_CONFIG_RC
		[[ \$args != *" --format json "* ]] || exec "$real_docker" "\$@"
		[[ \$args == *" --quiet "* ]] || echo "name: \${STUB_PROJECT-lorem-host}" ;;
	*" build "*)
		pwd -P >>"$T/compose-cwd"
		for a in "\$@"; do
			case "\$a" in
				LOREM_BUILD_SHA=*) printf '%s' "\${a#*=}" >"$T/built-sha" ;;
				CORE_TAG=*) printf '%s' "\${a#*=}" >"$T/built-tag" ;;
			esac
		done
		;;
	*" scripts/seed.ts "*) exit \${STUB_RESET_RC:-0} ;;
	*" printenv LOREM_BUILD_SHA "*) cat "$T/built-sha" ;;
	*" printenv CORE_TAG "*)
		if [[ -n \${STUB_CORE_TAG:-} ]]; then echo "\$STUB_CORE_TAG"; else cat "$T/built-tag"; fi
		;;
esac
exit 0
STUB
	cat >"$T/bin/curl" <<'STUB'
#!/usr/bin/env bash
[[ " $* " == *healthz* ]] || [[ -n ${STUB_GATE:-} ]] || echo '<html>directory</html>'
[[ " $* " == *healthz* || -z ${STUB_GATE:-} ]] || echo '<input name="gate-password">'
exit 0
STUB
	# Fails by default, as it must for an account with no sudo rights, and logs
	# every call so a test can prove the rootless path never reached for it.
	# STUB_SUDO_RC=0 grants it: the command then runs, marked as under sudo.
	cat >"$T/bin/sudo" <<STUB
#!/usr/bin/env bash
echo "sudo \$*" >>"$T/sudo.log"
[[ \${STUB_SUDO_RC:-1} == 0 ]] || exit \${STUB_SUDO_RC:-1}
while [[ \${1:-} == -* ]]; do shift; done
((\$#)) || exit 0
STUB_UNDER_SUDO=1 exec "\$@"
STUB
	chmod +x "$T/bin/docker" "$T/bin/curl" "$T/bin/sudo"
	# A real socket, because deploy.sh asks for one with -S; nothing listens.
	mkdir -p "$T/run"
	chmod 700 "$T/run"
	python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$T/run/docker.sock"
}

fixture() {
	T=$(mktemp -d)
	stubs
	# Exported rather than passed per call, so the review tests that run
	# deploy.sh with their own environment reach the same rootless socket.
	export XDG_RUNTIME_DIR="$T/run"
	unset DOCKER_HOST

	# The rootless layout's own dumps directory, and another environment this
	# account is shut out of: its directory is mode 000, as another account's home
	# is to this one. Exported for the same reason as XDG_RUNTIME_DIR.
	mkdir -m 700 "$T/dumps"
	export LOREM_BACKUP_DIR="$T/dumps"
	mkdir -p "$T/other-env/secrets" "$T/other-env/volumes" "$T/other-env/dumps"
	echo 'SESSION_SECRET=x' >"$T/other-env/secrets/.env"
	chmod 000 "$T/other-env"
	export LOREM_PEER_PATHS="$T/other-env/secrets/.env $T/other-env/volumes $T/other-env/dumps"

	mkdir -p "$T/secrets"
	printf 'ORIGIN=https://www.example.org\nPUBLIC_BASE_DOMAIN=example.org\nSKIN_DIR=..\n' >"$T/secrets/.env"
	printf 'POSTGRES_USER=u\nPOSTGRES_PASSWORD=p\nPOSTGRES_DB=d\n' >"$T/secrets/postgres.env"
	chmod 600 "$T/secrets/.env" "$T/secrets/postgres.env"

	git init --quiet --bare -b main "$T/core.git"
	git init --quiet -b main "$T/core-src"
	g "$T/core-src" remote add origin "$T/core.git"
	mkdir -p "$T/core-src/deploy" "$T/core-src/src/lib/server"
	cp "$SUT" "$T/core-src/deploy/deploy.sh"
	cp "$HERE/forced-command.sh" "$T/core-src/deploy/forced-command.sh"
	# The real compose files, from the repository under test: review tests run
	# this fixture from a scratch copy and name the repository as AUDIT_ROOT.
	local repo=${AUDIT_ROOT:-${HERE%/deploy}}
	cp "$repo/docker-compose.yml" "$T/core-src/docker-compose.yml"
	cp "$repo/deploy/mailpit.compose.yml" "$T/core-src/deploy/mailpit.compose.yml"
	echo 'export const one = 1;' >"$T/core-src/src/lib/server/migrations.ts"
	commit_core 'core one' v0.1.0
	echo 'notes' >"$T/core-src/NOTES"
	commit_core 'core notes' v0.1.1
	echo '# a later revision' >>"$T/core-src/deploy/deploy.sh"
	commit_core 'core script' v0.2.0
	echo 'export const two = 2;' >>"$T/core-src/src/lib/server/migrations.ts"
	commit_core 'core migration' v0.3.0
	echo 'more' >>"$T/core-src/NOTES"
	commit_core 'core between releases'

	git init --quiet --bare -b main "$T/site.git"
	git init --quiet -b main "$T/site-src"
	g "$T/site-src" remote add origin "$T/site.git"
	g "$T/site-src" submodule --quiet add "$T/core.git" core
	g "$T/site-src/core" checkout --quiet v0.1.0
	echo 'id: site' >"$T/site-src/skin.yaml"
	g "$T/site-src" add -A
	g "$T/site-src" commit --quiet -m 'site one'
	g "$T/site-src" push --quiet origin main

	git clone --quiet --recurse-submodules "$T/site.git" "$T/host" 2>/dev/null
	git clone --quiet "$T/core.git" "$T/alone"
	: >"$T/docker.log"
}

# No TTY on stdin, as under CI's forced command, so the run never prompts.
deploy() {
	local root=$1
	shift
	PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" \
		"$root/deploy/deploy.sh" "$@" </dev/null >"$T/out" 2>&1
	rc=$?
}
pinned() { deploy "$T/host/core" "$@"; }
standalone() { deploy "$T/alone" "$@"; }

out_has() { grep -qF -- "$1" "$T/out"; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }
# A peer directory is mode 000 on purpose, and rm cannot descend into it.
cleanup() {
	chmod -R u+rwx "$T" 2>/dev/null
	rm -rf "$T"
}

# ----------------------------------------------------------------- layout ----

fixture
pinned --dry-run
if ((rc == 0)) && out_has "layout: pinned, deploying $(cd "$T/host" && pwd -P) with core at core"; then
	ok 'layout: a submodule checkout deploys its superproject'
else
	bad 'layout: a submodule checkout deploys its superproject' "rc=$rc" "$(cat "$T/out")"
fi
standalone --dry-run
if ((rc == 0)) && out_has "layout: standalone, deploying $T/alone"; then
	ok 'layout: a checkout with no superproject deploys itself'
else
	bad 'layout: a checkout with no superproject deploys itself' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------- a full pinned run ----

fixture
pin v0.1.1
pinned
want_sha=$(sha "$T/site.git" main)
if ((rc == 0)) && [[ $(sha "$T/host") == "$want_sha" && $(sha "$T/host/core") == $(sha "$T/core.git" v0.1.1) ]] &&
	[[ $(cat "$T/built-sha") == "$want_sha" && $(cat "$T/built-tag") == v0.1.1 ]] &&
	out_has "running ${want_sha:0:7}, core v0.1.1" &&
	[[ $(sort -u "$T/compose-cwd") == $(cd "$T/host/core" && pwd -P) ]]; then
	ok 'pinned: the site and core both move, and the build is stamped with both'
else
	bad 'pinned: the site and core both move, and the build is stamped with both' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
pin v0.1.1
STUB_CORE_TAG=v0.1.0 pinned
if ((rc == 7)) && out_has "reports core 'v0.1.0', not 'v0.1.1'"; then
	ok 'verify: a container reporting another core tag fails the deploy'
else
	bad 'verify: a container reporting another core tag fails the deploy' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
sed -i.bak '/^SKIN_DIR=/d' "$T/secrets/.env"
pinned --dry-run
if ((rc == 4)) && out_has 'SKIN_DIR is not set'; then
	ok "config: a pinned deploy with no SKIN_DIR is refused before the build"
else
	bad "config: a pinned deploy with no SKIN_DIR is refused before the build" "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------- submodule refusals ----

fixture
pin v0.1.1
git -C "$T/host" config submodule.core.update none
pinned
if ((rc == 2)) && out_has "core is at $(sha "$T/core.git" v0.1.0 | cut -c1-12), but" &&
	! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'submodule: core left behind by the update stops the deploy before any build'
else
	bad 'submodule: core left behind by the update stops the deploy before any build' "rc=$rc" "$(cat "$T/out")" "$(cat "$T/docker.log")"
fi
cleanup

# ------------------------------------------------ interrupted transitions ----

# The host the mismatch stop leaves behind: the parent at the new pin, core at
# the old one, and update = none unset so the next run is able to sync.
stopped_sync() {
	fixture
	first=$(sha "$T/host")
	first_core=$(sha "$T/host/core")
	pin v0.2.0
	g "$T/host" config submodule.core.update none
	pinned
	stop_rc=$rc
	g "$T/host" config --unset submodule.core.update
}

stopped_sync
pinned
retry_rc=$rc
left=$([[ -e $T/host/.git/lorem-deploy/core-transition ]] && echo yes || echo no)
pinned --rollback
if ((stop_rc == 2 && retry_rc == 0 && rc == 0)) && [[ $left == no ]] &&
	[[ $(sha "$T/host") == "$first" && $(sha "$T/host/core") == "$first_core" ]]; then
	ok 'transition: a re-run finishes a stopped sync, and rollback still reaches the release before it'
else
	bad 'transition: a re-run finishes a stopped sync, and rollback still reaches the release before it' \
		"stop rc=$stop_rc, retry rc=$retry_rc, rollback rc=$rc, marker left=$left" "$(cat "$T/out")"
fi
cleanup

stopped_sync
pin v0.3.0
pinned
forward_rc=$rc
pinned --rollback
if ((stop_rc == 2 && forward_rc == 0 && rc == 0)) &&
	[[ $(sha "$T/host") == "$first" && $(sha "$T/host/core") == "$first_core" ]]; then
	ok 'transition: deploying past a stopped sync keeps the release that was running as the predecessor'
else
	bad 'transition: deploying past a stopped sync keeps the release that was running as the predecessor' \
		"stop rc=$stop_rc, forward rc=$forward_rc, rollback rc=$rc" "$(cat "$T/out")"
fi
cleanup

stopped_sync
echo 'edited on the host' >>"$T/host/skin.yaml"
pinned --rollback
if ((rc == 2)) && out_has 'uncommitted changes'; then
	ok 'transition: a file edit beside the gitlink drift is still a dirty tree'
else
	bad 'transition: a file edit beside the gitlink drift is still a dirty tree' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

stopped_sync
echo 'edited inside core' >>"$T/host/core/NOTES"
pinned --rollback
if ((rc == 2)) && out_has 'uncommitted changes'; then
	ok 'transition: an edit inside core is still a dirty tree'
else
	bad 'transition: an edit inside core is still a dirty tree' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

stopped_sync
g "$T/host/core" checkout --quiet v0.1.1
pinned --rollback
if ((rc == 2)) && out_has 'uncommitted changes'; then
	ok 'transition: core moved by hand to a third commit is not the recorded drift'
else
	bad 'transition: core moved by hand to a third commit is not the recorded drift' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

stopped_sync
g "$T/host" add core
pinned --rollback
if ((rc == 2)) && out_has 'uncommitted changes'; then
	ok 'transition: a staged gitlink is an operator edit, not the recorded drift'
else
	bad 'transition: a staged gitlink is an operator edit, not the recorded drift' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# A resume starts from the core commit the stopped run left checked out, so the
# migration range and the script comparison run from there, and the pass after
# it, already running the new script, has nothing left to report.
stopped_sync
pin v0.3.0
g "$T/host" config submodule.core.update none
pinned
g "$T/host" config --unset submodule.core.update
pinned
resume_warned=no
out_has 'migrations.ts changes in this range' && out_has 'core/deploy/deploy.sh changed in this range' && resume_warned=yes
resume_rc=$rc
pinned
if ((stop_rc == 2 && resume_rc == 0 && rc == 0)) && [[ $resume_warned == yes ]] &&
	! out_has 'changed in this range' && ! out_has 'migrations.ts changes'; then
	ok 'transition: a resume warns for the core range it performs, and the next pass is quiet'
else
	bad 'transition: a resume warns for the core range it performs, and the next pass is quiet' \
		"stop rc=$stop_rc, resume rc=$resume_rc, warned=$resume_warned, next rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Each setting below hides a real edit from a plain `git status`.
hidden_edit() {
	local label=$1 key=$2 value=$3 where=$4
	fixture
	pin v0.1.1
	g "$T/host" config "$key" "$value"
	echo 'host edit' >>"$T/host/$where"
	pinned
	if ((rc == 2)) && out_has 'uncommitted changes' && ! grep -qE ' (build|run) ' "$T/docker.log"; then
		ok "dirty: $label"
	else
		bad "dirty: $label" "rc=$rc" "$(cat "$T/out")"
	fi
	cleanup
}
hidden_edit 'an edit inside core is refused under diff.ignoreSubmodules=all' \
	diff.ignoreSubmodules all core/src/lib/server/migrations.ts
hidden_edit 'an edit inside core is refused under submodule.core.ignore=all' \
	submodule.core.ignore all core/NOTES
hidden_edit 'an untracked file in the site is refused under status.showUntrackedFiles=no' \
	status.showUntrackedFiles no UNTRACKED

stopped_sync
g "$T/host" config status.showUntrackedFiles no
echo 'planted' >"$T/host/UNTRACKED"
pinned --rollback
if ((rc == 2)) && out_has 'uncommitted changes'; then
	ok 'transition: an untracked file hidden by config is not the recorded drift'
else
	bad 'transition: an untracked file hidden by config is not the recorded drift' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
pin v0.1.1
g "$T/host" update-index --assume-unchanged skin.yaml
echo 'host edit' >>"$T/host/skin.yaml"
pinned
if ((rc == 2)) && out_has 'skin.yaml' && out_has 'assume-unchanged or skip-worktree' &&
	[[ $(g "$T/host" ls-files -v skin.yaml) == 'h skin.yaml' ]] && ! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'dirty: a site file git is told not to check is refused, and its index bit left alone'
else
	bad 'dirty: a site file git is told not to check is refused, and its index bit left alone' \
		"rc=$rc, entry=$(g "$T/host" ls-files -v skin.yaml)" "$(cat "$T/out")"
fi
cleanup

# SIGTERM to the deploy the moment the real fast-forward returns: the parent
# has moved and nothing after the merge has run.
kill_after_merge() {
	REAL_GIT=$(command -v git)
	export REAL_GIT
	cat >"$T/bin/git" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == merge ]]; then
	"$REAL_GIT" "$@" || exit $?
	kill -TERM "$PPID"
	exit 0
fi
exec "$REAL_GIT" "$@"
STUB
	chmod +x "$T/bin/git"
}

fixture
pin v0.1.1
pinned
running=$(sha "$T/host")
running_core=$(sha "$T/host/core")
pin v0.2.0
kill_after_merge
pinned
stop_rc=$rc
rm "$T/bin/git"
pin v0.3.0
pinned
forward_rc=$rc
pinned --rollback
if ((stop_rc == 130 && forward_rc == 0 && rc == 0)) &&
	[[ $(sha "$T/host") == "$running" && $(sha "$T/host/core") == "$running_core" ]]; then
	ok 'transition: advancing past a move the interrupt cut short keeps the running release as predecessor'
else
	bad 'transition: advancing past a move the interrupt cut short keeps the running release as predecessor' \
		"stop rc=$stop_rc, forward rc=$forward_rc, rollback rc=$rc" "$(cat "$T/out")"
fi
cleanup

kill_before_move() {
	cat >"$T/bin/git" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == merge || $1 == checkout ]]; then
	kill -TERM "$PPID"
	exit 0
fi
exec "$REAL_GIT" "$@"
STUB
	chmod +x "$T/bin/git"
}

fixture
running=$(sha "$T/host")
running_core=$(sha "$T/host/core")
pin v0.2.0
g "$T/host" config submodule.core.update none
pinned
stop_rc=$rc
g "$T/host" config --unset submodule.core.update
stopped=$(sha "$T/host")
pin v0.3.0
kill_before_move
pinned
first_rc=$rc
pinned
second_rc=$rc
rm "$T/bin/git"
held=$([[ $(sha "$T/host") == "$stopped" && $(sha "$T/host/core") == "$running_core" ]] && echo yes || echo no)
pinned
forward_rc=$rc
forward_core=$(sha "$T/host/core")
pinned --rollback
if ((stop_rc == 2 && first_rc == 130 && second_rc == 130 && forward_rc == 0 && rc == 0)) && [[ $held == yes &&
	$forward_core == $(sha "$T/core.git" v0.3.0) && $(sha "$T/host") == "$running" && $(sha "$T/host/core") == "$running_core" ]]; then
	ok 'transition: repeated interrupts before the move keep the stopped sync recoverable and its predecessor'
else
	bad 'transition: repeated interrupts before the move keep the stopped sync recoverable and its predecessor' \
		"stop rc=$stop_rc, interrupts rc=$first_rc/$second_rc, held=$held, forward rc=$forward_rc, rollback rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
g "$T/alone" reset --quiet --hard v0.1.1
running=$(sha "$T/alone")
kill_after_merge
standalone
stop_rc=$rc
rm "$T/bin/git"
moved=$(sha "$T/alone")
standalone --rollback
if ((stop_rc == 130 && rc == 0)) && [[ $moved != "$running" && $(sha "$T/alone") == "$running" ]]; then
	ok 'transition: standalone, rollback after an interrupt past the move returns to the release before it'
else
	bad 'transition: standalone, rollback after an interrupt past the move returns to the release before it' \
		"stop rc=$stop_rc, rollback rc=$rc, moved=$moved" "$(cat "$T/out")"
fi
cleanup

fixture
loose=$(sha "$T/core.git" main)
pin "$loose"
before=$(sha "$T/host")
pinned
if ((rc == 2)) && out_has "Core is pinned at ${loose:0:12}, which is not a release tag (nearest: v0.3.0)" &&
	[[ $(sha "$T/host") == "$before" ]] && ! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'tag: an untagged core is refused, naming the commit and the nearest tag, before anything moves'
else
	bad 'tag: an untagged core is refused, naming the commit and the nearest tag, before anything moves' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# --------------------------------------------------------- migration diff ----

fixture
pin v0.2.0
pinned
pin v0.3.0
pinned --dry-run
if ((rc == 0)) && out_has 'migrations.ts changes in this range'; then
	ok 'migrations, pinned: a pointer move that changes core migrations.ts warns'
else
	bad 'migrations, pinned: a pointer move that changes core migrations.ts warns' "rc=$rc" "$(cat "$T/out")"
fi
pinned
mkdir -p "$T/site-src/src/lib/server"
echo 'site file' >"$T/site-src/src/lib/server/migrations.ts"
g "$T/site-src" add -A
g "$T/site-src" commit --quiet -m 'site file at the path core uses'
g "$T/site-src" push --quiet origin main
pinned --dry-run
if ((rc == 0)) && ! out_has 'migrations.ts changes'; then
	ok "migrations, pinned: the site's own file at that path is not core's schema"
else
	bad "migrations, pinned: the site's own file at that path is not core's schema" "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
g "$T/alone" reset --quiet --hard v0.2.0
standalone --dry-run
if ((rc == 0)) && out_has 'migrations.ts changes in this range'; then
	ok 'migrations, standalone: a range that changes migrations.ts warns'
else
	bad 'migrations, standalone: a range that changes migrations.ts warns' "rc=$rc" "$(cat "$T/out")"
fi
g "$T/alone" reset --quiet --hard v0.3.0
standalone --dry-run
if ((rc == 0)) && ! out_has 'migrations.ts changes'; then
	ok 'migrations, standalone: a range that leaves it alone is quiet'
else
	bad 'migrations, standalone: a range that leaves it alone is quiet' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------------ self-update ----

fixture
pin v0.1.1
pinned
if ((rc == 0)) && ! out_has 'changed in this range'; then
	ok 'self-update: a pointer move that leaves deploy.sh alone is quiet'
else
	bad 'self-update: a pointer move that leaves deploy.sh alone is quiet' "rc=$rc" "$(cat "$T/out")"
fi
pin v0.2.0
pinned
if ((rc == 0)) && out_has 'core/deploy/deploy.sh changed in this range' && out_has 're-run core/deploy/deploy.sh'; then
	ok 'self-update: a pointer move that changes deploy.sh warns'
else
	bad 'self-update: a pointer move that changes deploy.sh warns' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# --------------------------------------------------------------- rollback ----

fixture
first=$(sha "$T/host")
first_core=$(sha "$T/host/core")
pin v0.2.0
pinned
moved=$(sha "$T/host/core")
pinned --rollback
if ((rc == 0)) && [[ $(sha "$T/host") == "$first" && $(sha "$T/host/core") == "$first_core" && $moved != "$first_core" ]] &&
	[[ $(cat "$T/built-tag") == v0.1.0 ]]; then
	ok 'rollback: the site and its core return together'
else
	bad 'rollback: the site and its core return together' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
first=$(sha "$T/host")
first_core=$(sha "$T/host/core")
pin v0.1.1
STUB_CORE_TAG=v9.9.9 pinned
failed_rc=$rc
pinned
retry_rc=$rc
pinned --rollback
if ((failed_rc == 7 && retry_rc == 0 && rc == 0)) &&
	[[ $(sha "$T/host") == "$first" && $(sha "$T/host/core") == "$first_core" ]]; then
	ok 'rollback: a failed pass that moved, then a retry that did not, still returns to the old release'
else
	bad 'rollback: a failed pass that moved, then a retry that did not, still returns to the old release' \
		"failed rc=$failed_rc, retry rc=$retry_rc, rollback rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------- the tree that builds ----

fixture
echo 'local' >"$T/alone/LOCAL"
g "$T/alone" add LOCAL
g "$T/alone" commit --quiet -m 'local commit'
before=$(sha "$T/alone")
standalone
if ((rc == 2)) && out_has 'is not an ancestor of origin/main' && [[ $(sha "$T/alone") == "$before" ]] &&
	! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'target, standalone: a checkout ahead of origin/main is refused before anything builds'
else
	bad 'target, standalone: a checkout ahead of origin/main is refused before anything builds' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
before=$(sha "$T/alone")
standalone --ref v0.1.0
if ((rc == 2)) && out_has 'is not an ancestor of v0.1.0' && [[ $(sha "$T/alone") == "$before" ]] &&
	! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'target: a --ref behind the checkout is refused, not built under its stamp'
else
	bad 'target: a --ref behind the checkout is refused, not built under its stamp' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
standalone
if ((rc == 0)) && [[ $(cat "$T/built-sha") == $(sha "$T/core.git" main) && -z $(cat "$T/built-tag") ]] &&
	out_has "running $(sha "$T/core.git" main | cut -c1-7)"; then
	ok 'verify, standalone: an untagged checkout deploys with an empty core tag'
else
	bad 'verify, standalone: an untagged checkout deploys with an empty core tag' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
pin v0.1.1
sed -i.bak 's@cat "\(.*\)/built-sha" ;;@exit 1 ;;@' "$T/bin/docker"
pinned
if ((rc == 7)) && out_has 'reports no LOREM_BUILD_SHA' && ! out_has "reports core"; then
	ok 'verify: a missing build stamp fails the deploy even when the core tag matches'
else
	bad 'verify: a missing build stamp fails the deploy even when the core tag matches' "rc=$rc" "$(cat "$T/out")"
fi
pinned --no-verify
if ((rc == 0)) && out_has 'Skipping verification'; then
	ok 'verify: --no-verify still skips the stamp checks'
else
	bad 'verify: --no-verify still skips the stamp checks' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------- rootless (E56) ----

no_build() { ! grep -qE ' (build|run|up) ' "$T/docker.log"; }

fixture
standalone
sock="unix://$T/run/docker.sock"
if ((rc == 0)) && out_has "docker: rootless, $T/run/docker.sock" &&
	[[ $(grep -v ' compose version$' "$T/docker-host.log" | cut -d' ' -f1 | sort -u) == "$sock" ]] &&
	[[ ! -e $T/sudo.log ]]; then
	ok 'rootless: the socket at $XDG_RUNTIME_DIR/docker.sock deploys, and sudo is never invoked'
else
	bad 'rootless: the socket at $XDG_RUNTIME_DIR/docker.sock deploys, and sudo is never invoked' \
		"rc=$rc" "hosts: $(cat "$T/docker-host.log")" "sudo: $(cat "$T/sudo.log" 2>/dev/null)" "$(cat "$T/out")"
fi
cleanup

fixture
python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$T/alt.sock"
DOCKER_HOST="unix://$T/alt.sock" standalone --dry-run
if ((rc == 0)) && [[ $(grep -v ' compose version$' "$T/docker-host.log" | cut -d' ' -f1 | sort -u) == "unix://$T/alt.sock" ]]; then
	ok 'rootless: DOCKER_HOST naming a socket outranks the runtime directory'
else
	bad 'rootless: DOCKER_HOST naming a socket outranks the runtime directory' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
rm -f "$T/run/docker.sock"
standalone
if ((rc == 2)) && out_has "No rootless docker socket at $T/run/docker.sock" &&
	out_has "'systemctl --user enable --now docker'" && out_has 'LOREM_DOCKER_MODE=sudo' &&
	[[ ! -e $T/sudo.log ]] && no_build; then
	ok 'rootless: no socket refuses before anything builds, names both fixes, and never tries sudo'
else
	bad 'rootless: no socket refuses before anything builds, names both fixes, and never tries sudo' "rc=$rc" "$(cat "$T/out")"
fi
DOCKER_HOST=tcp://127.0.0.1:2375 standalone --dry-run
if ((rc == 2)) && out_has 'which is not a unix socket'; then
	ok 'rootless: a DOCKER_HOST that is not a unix socket is refused'
else
	bad 'rootless: a DOCKER_HOST that is not a unix socket is refused' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
STUB_ROOTLESS='' standalone
if ((rc == 2)) && out_has 'is not rootless, so it builds and runs as root' && [[ ! -e $T/sudo.log ]] && no_build; then
	ok 'rootless: a socket whose daemon runs as root is refused'
else
	bad 'rootless: a socket whose daemon runs as root is refused' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
chmod 000 "$T/secrets/.env"
standalone
if ((rc == 4)) && out_has "Cannot read $T/secrets/.env as $(id -un)" && out_has 'chmod 600' &&
	[[ ! -e $T/sudo.log ]] && no_build; then
	ok 'rootless: a secrets file this account cannot read is refused with the fix, not read through sudo'
else
	bad 'rootless: a secrets file this account cannot read is refused with the fix, not read through sudo' "rc=$rc" "$(cat "$T/out")"
fi
chmod 640 "$T/secrets/.env"
standalone
if ((rc == 4)) && out_has "$T/secrets/.env is mode 640" && no_build; then
	ok 'rootless: a secrets file other accounts can read is refused'
else
	bad 'rootless: a secrets file other accounts can read is refused' "rc=$rc" "$(cat "$T/out")"
fi
chmod 600 "$T/secrets/.env"
chmod 604 "$T/secrets/postgres.env"
standalone --dry-run
if ((rc == 4)) && out_has "$T/secrets/postgres.env is mode 604"; then
	ok "rootless: the database's secrets file is held to the same mode"
else
	bad "rootless: the database's secrets file is held to the same mode" "rc=$rc" "$(cat "$T/out")"
fi
chmod 600 "$T/secrets/postgres.env"
chmod 750 "$T/dumps"
standalone
if ((rc == 4)) && out_has "$T/dumps is mode 750" && out_has "chmod 700 $T/dumps" && no_build; then
	ok 'rootless: a dumps directory other accounts can enter is refused before anything builds'
else
	bad 'rootless: a dumps directory other accounts can enter is refused before anything builds' "rc=$rc" "$(cat "$T/out")"
fi
chmod 700 "$T/dumps"
LOREM_BACKUP_DIR=/var/backups/lorem-host-absent standalone --dry-run
missing_rc=$rc missing_out=$(cat "$T/out")
ln -s "$T/dumps" "$T/dumps-link"
LOREM_BACKUP_DIR="$T/dumps-link" standalone --dry-run
if ((missing_rc == 4)) && [[ $missing_out == *'/var/backups/lorem-host-absent is not a directory'* ]] &&
	((rc == 4)) && out_has "$T/dumps-link is not a directory"; then
	ok 'rootless: a missing or symlinked dumps directory is refused'
else
	bad 'rootless: a missing or symlinked dumps directory is refused' \
		"missing rc=$missing_rc" "$missing_out" "link rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
rm -f "$T/run/docker.sock"
STUB_DAEMON_ROOT_ONLY=1 STUB_SUDO_RC=0 LOREM_DOCKER_MODE=sudo standalone
if ((rc == 0)) && out_has 'through sudo (LOREM_DOCKER_MODE=sudo)' && grep -q '^sudo docker compose .* build ' "$T/sudo.log"; then
	ok 'sudo: LOREM_DOCKER_MODE=sudo keeps the root-daemon path for an operator who opts in'
else
	bad 'sudo: LOREM_DOCKER_MODE=sudo keeps the root-daemon path for an operator who opts in' "rc=$rc" "$(cat "$T/out")"
fi
LOREM_DOCKER_MODE=both standalone --dry-run
if ((rc == 4)) && out_has "LOREM_DOCKER_MODE is 'both'"; then
	ok 'sudo: an unknown LOREM_DOCKER_MODE is refused, not read as either'
else
	bad 'sudo: an unknown LOREM_DOCKER_MODE is refused, not read as either' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# The isolation check, as either environment's account against the other's.
# A deploy makes every check but the sudo probe; --check-isolation adds it.
fixture
STUB_SUDO_RC=0 standalone --check-isolation
audit_rc=$rc audit_out=$(cat "$T/out")
rm -f "$T/sudo.log"
STUB_SUDO_RC=0 standalone --dry-run
if ((audit_rc == 2)) && [[ $audit_out == *"'sudo -n true' succeeds"* && $audit_out != *'isolated:'* ]] &&
	((rc == 0)) && [[ ! -e $T/sudo.log ]] && ! out_has 'isolated:'; then
	ok 'isolation: the audit refuses an account that holds sudo, and a deploy never asks'
else
	bad 'isolation: the audit refuses an account that holds sudo, and a deploy never asks' \
		"audit rc=$audit_rc" "$audit_out" "deploy rc=$rc" "$(cat "$T/out")"
fi
STUB_PS=$'lorem-host lorem-host\ncommunity-prod prod' standalone
if ((rc == 2)) && out_has "container community-prod, of project 'prod', not 'lorem-host'" && no_build; then
	ok "isolation: a daemon showing another project's container is refused"
else
	bad "isolation: a daemon showing another project's container is refused" "rc=$rc" "$(cat "$T/out")"
fi
STUB_PS='lorem-host lorem-host' standalone --dry-run
deploy_rc=$rc deploy_out=$(cat "$T/out")
STUB_PS='lorem-host lorem-host' standalone --check-isolation
if ((deploy_rc == 0)) && [[ $deploy_out == *"separated: only project 'lorem-host' on this daemon, 3 peer path(s) unreadable"* ]] &&
	[[ $deploy_out != *'isolated:'* ]] &&
	((rc == 0)) && out_has "isolated: no sudo, only project 'lorem-host' on this daemon, 3 peer path(s) unreadable" &&
	[[ $(cat "$T/sudo.log") == 'sudo -n true' ]] && ! grep -qE ' (build|run|up|pull) ' "$T/docker.log"; then
	ok "isolation: own containers pass; only the audit probes sudo, prints isolated:, and builds nothing"
else
	bad "isolation: own containers pass; only the audit probes sudo, prints isolated:, and builds nothing" \
		"deploy rc=$deploy_rc" "$deploy_out" "audit rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Missing evidence refuses, on the deploy and the audit alike.
fixture
for args in '' --check-isolation; do
	STUB_PS_RC=42 standalone --dry-run $args
	ps_rc=$rc ps_out=$(cat "$T/out")
	STUB_CONFIG_RC=1 standalone --dry-run $args
	config_rc=$rc config_out=$(cat "$T/out")
	STUB_PROJECT='' standalone --dry-run $args
	name_rc=$rc name_out=$(cat "$T/out")
	# A deploy resolves compose inside its configuration check, which answers first;
	# the audit asks for the project alone.
	if [[ -n $args ]]; then
		config_ok=$((config_rc == 2)) config_says="'docker compose config' failed"
	else
		config_ok=$((config_rc == 4)) config_says='does not validate'
	fi
	if ((ps_rc == 2)) && [[ $ps_out == *"'docker ps -a' failed"* && $ps_out == *'Cannot connect to the Docker daemon'* ]] &&
		((config_ok)) && [[ $config_out == *"$config_says"* ]] &&
		((name_rc == 2)) && [[ $name_out == *'printed no project name'* ]] &&
		[[ "$ps_out$config_out$name_out" != *'isolated:'* && "$ps_out$config_out$name_out" != *'separated:'* ]]; then
		ok "isolation${args:+ $args}: a failed docker ps or compose config refuses instead of reading as empty"
	else
		bad "isolation${args:+ $args}: a failed docker ps or compose config refuses instead of reading as empty" \
			"ps rc=$ps_rc" "$ps_out" "config rc=$config_rc" "$config_out" "name rc=$name_rc" "$name_out"
	fi
	unset_rc='' blank_rc='' rel_rc=''
	(unset LOREM_PEER_PATHS && standalone --dry-run $args && echo "$rc" >"$T/rc")
	unset_rc=$(cat "$T/rc") unset_out=$(cat "$T/out")
	LOREM_PEER_PATHS='   ' standalone --dry-run $args
	blank_rc=$rc blank_out=$(cat "$T/out")
	LOREM_PEER_PATHS="$T/other-env/volumes other-env/dumps" standalone --dry-run $args
	rel_rc=$rc rel_out=$(cat "$T/out")
	if ((unset_rc == 2)) && [[ $unset_out == *'LOREM_PEER_PATHS is empty'* ]] &&
		((blank_rc == 2)) && [[ $blank_out == *'LOREM_PEER_PATHS is empty'* ]] &&
		((rel_rc == 2)) && [[ $rel_out == *'other-env/dumps in LOREM_PEER_PATHS is not an absolute path'* ]] &&
		[[ "$unset_out$blank_out$rel_out" != *'isolated:'* && "$unset_out$blank_out$rel_out" != *'separated:'* ]]; then
		ok "isolation${args:+ $args}: an unset, blank or relative peer list refuses rather than skipping the check"
	else
		bad "isolation${args:+ $args}: an unset, blank or relative peer list refuses rather than skipping the check" \
			"unset rc=$unset_rc" "$unset_out" "blank rc=$blank_rc" "$blank_out" "relative rc=$rel_rc" "$rel_out"
	fi
done
LOREM_DOCKER_MODE=sudo STUB_SUDO_RC=1 standalone --check-isolation
if ((rc == 2)) && out_has "LOREM_DOCKER_MODE is 'sudo'" && [[ ! -e $T/sudo.log ]]; then
	ok 'isolation --check-isolation: the sudo layout is refused, never certified'
else
	bad 'isolation --check-isolation: the sudo layout is refused, never certified' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Each account against the other's paths, as both environments' deploy.env
# files name them. The documented assignment is sourced as written, so a value
# bash cannot source fails here rather than on the host.
fixture
chmod 700 "$T/other-env"
for env in dev prod; do
	other=$([[ $env == dev ]] && echo prod || echo dev)
	mkdir -p "$T/home/community-$other/secrets" "$T/home/community-$other/.local/share/docker/volumes" "$T/home/community-$other/dumps"
	echo 'SESSION_SECRET=x' >"$T/home/community-$other/secrets/.env"
done
example=$(sed -n 's/^#\(LOREM_PEER_PATHS=.*\)$/\1/p' "$HERE/deploy.env.example")
documented=$(sed -n '/^```dotenv$/,/^```$/s/^\(LOREM_PEER_PATHS=.*\)$/\1/p' "$HERE/../docs/deployment.md")
for env in dev prod; do
	other=$([[ $env == dev ]] && echo prod || echo dev)
	line=$([[ $env == dev ]] && echo "$example" || echo "$documented")
	printf 'COMPOSE_PROJECT_NAME=community-%s\n%s\n' "$env" "${line//\/home\//$T/home/}" >"$T/alone/deploy/deploy.env"
	chmod 000 "$T/home/community-$other"
	(unset LOREM_PEER_PATHS && STUB_PROJECT=community-$env STUB_PS="community-$env community-$env" \
		standalone --check-isolation && echo "$rc" >"$T/rc")
	shut_rc=$(cat "$T/rc") shut_out=$(cat "$T/out")
	chmod 755 "$T/home/community-$other"
	(unset LOREM_PEER_PATHS && STUB_PROJECT=community-$env STUB_PS="community-$env community-$env" \
		standalone --dry-run && echo "$rc" >"$T/rc")
	open_rc=$(cat "$T/rc") open_out=$(cat "$T/out")
	if [[ $line == *"community-$other"* ]] && ((shut_rc == 0)) &&
		[[ $shut_out == *"isolated: no sudo, only project 'community-$env' on this daemon, 3 peer path(s) unreadable"* ]] &&
		((open_rc == 2)) && [[ $open_out == *"$T/home/community-$other/secrets/.env belongs to the other environment"* ]] &&
		[[ $open_out == *"$T/home/community-$other/dumps belongs to the other environment"* ]]; then
		ok "isolation: $env, sourcing its deploy.env, is shut out of $other's secrets, volumes and dumps, and refuses when it is not"
	else
		bad "isolation: $env, sourcing its deploy.env, is shut out of $other's secrets, volumes and dumps, and refuses when it is not" \
			"line: $line" "shut rc=$shut_rc" "$shut_out" "open rc=$open_rc" "$open_out"
	fi
done
rm -f "$T/alone/deploy/deploy.env"
cleanup

fixture
mkdir -p "$T/peer/home/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo 'SESSION_SECRET=x' >"$T/peer/home/secrets/.env"
chmod 000 "$T/peer/volumes" "$T/peer/home" "$T/peer/dumps"
LOREM_PEER_PATHS="$T/peer/home/secrets/.env $T/peer/volumes $T/peer/dumps" standalone --dry-run
shut_rc=$rc shut_out=$(cat "$T/out")
chmod 700 "$T/peer/home"
LOREM_PEER_PATHS="$T/peer/home/secrets/.env $T/peer/volumes" standalone --dry-run
open_rc=$rc open_out=$(cat "$T/out")
LOREM_PEER_PATHS="$T/peer/home/secrets/env" standalone --dry-run
if ((shut_rc == 0)) && [[ $shut_out == *'3 peer path(s) unreadable'* ]] &&
	((open_rc == 2)) && [[ $open_out == *"$T/peer/home/secrets/.env belongs to the other environment"* ]] &&
	((rc == 2)) && out_has 'does not exist, so checking it proves nothing'; then
	ok "isolation: the other environment's secrets, volumes and dumps must be unreadable, and must exist"
else
	bad "isolation: the other environment's secrets, volumes and dumps must be unreadable, and must exist" \
		"shut rc=$shut_rc" "$shut_out" "open rc=$open_rc" "$open_out" "typo rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Three entries are not three resources unless each is its own object in its
# own role: an alias, a swap, a spare spelling or a fourth entry all refuse.
fixture
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps"
echo 'SESSION_SECRET=x' >"$T/peer/secrets/.env"
chmod 000 "$T/peer/secrets/.env" "$T/peer/volumes" "$T/peer/dumps"
echo 'x' >"$T/peer/file"
chmod 000 "$T/peer/file"
ln -s "$T/peer/volumes" "$T/peer/volumes-alias"
s=$T/peer/secrets/.env v=$T/peer/volumes d=$T/peer/dumps
failed=()
for case in "alias|$s $v $v-alias|$v-alias is the same file as another entry" \
	"alias-first|$s $v-alias $v|$v is the same file as another entry" \
	"swap|$v $s $d|$v is a directory, but the first entry" \
	"swap-dir|$s $v $T/peer/file|$T/peer/file is not a directory, but entry 3" \
	"dot|$s $T/peer/./volumes $d|$T/peer/./volumes in LOREM_PEER_PATHS is not normalized" \
	"dotdot|$s $v $T/peer/volumes/../dumps|is not normalized" \
	"trailing|$s $v $d/|$d/ in LOREM_PEER_PATHS is not normalized" \
	"four|$s $v $d $T/peer|names 4 path(s); it takes exactly three"; do
	IFS='|' read -r name peers want <<<"$case"
	for args in --dry-run --check-isolation; do
		LOREM_PEER_PATHS="$peers" standalone "$args"
		((rc == 2)) && out_has "$want" && ! out_has 'separated:' && ! out_has 'isolated:' ||
			failed+=("$name $args rc=$rc" "$(cat "$T/out")")
	done
done
LOREM_PEER_PATHS="$s $v $d" standalone --check-isolation
if ((${#failed[@]} == 0)) && ((rc == 0)) && out_has '3 peer path(s) unreadable'; then
	ok 'isolation: an aliased, swapped, unnormalized or extra peer entry refuses; the three distinct resources pass'
else
	bad 'isolation: an aliased, swapped, unnormalized or extra peer entry refuses; the three distinct resources pass' \
		"${failed[@]}" "clean rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Permission denied only proves a path is closed, not that it is a different
# resource from its neighbors, so aliases have to be caught above the denial.
fixture
mkdir -p "$T/peer/secrets" "$T/peer/home/volumes" "$T/peer/home/dumps"
echo 'SESSION_SECRET=x' >"$T/peer/secrets/.env"
ln -s "$T/peer/home" "$T/peer/abs"
ln -s home "$T/peer/rel"
ln -s "$T/peer/home/volumes" "$T/peer/into"
ln -s loop "$T/peer/loop"
ln -s home/sub/../volumes "$T/peer/up"
chmod 000 "$T/peer/secrets/.env" "$T/peer/home"
s=$T/peer/secrets/.env v=$T/peer/home/volumes d=$T/peer/home/dumps
failed=()
for env in dev prod; do
	for case in "absolute-alias|$s $v $T/peer/abs/volumes|$T/peer/abs/volumes is the same file as another entry" \
		"relative-alias|$s $T/peer/rel/volumes $v|$v is the same file as another entry" \
		"link-into-hidden|$s $v $T/peer/into|$T/peer/into is the same file as another entry" \
		"loop|$s $v $T/peer/loop/dumps|cannot establish what $T/peer/loop/dumps" \
		"dotdot-below-denial|$s $d $T/peer/up|cannot establish what $T/peer/up"; do
		IFS='|' read -r name peers want <<<"$case"
		for args in --dry-run --check-isolation; do
			LOREM_PEER_PATHS="$peers" STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" \
				standalone "$args"
			((rc == 2)) && out_has "$want" && ! out_has 'separated:' && ! out_has 'isolated:' ||
				failed+=("$env $name $args rc=$rc" "$(cat "$T/out")")
		done
	done
	LOREM_PEER_PATHS="$s $v $d" STUB_PROJECT="community-$env" STUB_PS="community-$env community-$env" \
		standalone --check-isolation
	((rc == 0)) && out_has '3 peer path(s) unreadable' || failed+=("$env distinct rc=$rc" "$(cat "$T/out")")
done
if ((${#failed[@]} == 0)); then
	ok 'isolation: routes into one hidden directory count once, unsettled routes refuse, distinct hidden names pass'
else
	bad 'isolation: routes into one hidden directory count once, unsettled routes refuse, distinct hidden names pass' \
		"${failed[@]}"
fi
chmod 755 "$T/peer/home"
cleanup

# Identity and access have to describe the one pathname the kernel looks up: a
# link whose target only resolves after string simplification names nothing, and
# '..' out of a directory nobody may search stops where the kernel stops.
fixture
mkdir -p "$T/peer/secrets" "$T/peer/volumes" "$T/peer/dumps" "$T/peer/sub" "$T/peer/closed"
echo 'SESSION_SECRET=x' >"$T/peer/secrets/.env"
echo 'x' >"$T/peer/file"
ln -s "$T/peer/file/." "$T/peer/file-dot"
ln -s "$T/peer/file/../secrets/.env" "$T/peer/file-dotdot"
ln -s "$T/peer/file//" "$T/peer/file-slashes"
ln -s "$T/peer/missing/../secrets/.env" "$T/peer/missing-dotdot"
ln -s "$T/peer/closed/../secrets/.env" "$T/peer/closed-dotdot"
ln -s "$T/peer/secrets/./.env" "$T/peer/ok-secrets"
ln -s "$T/peer/volumes/" "$T/peer/ok-volumes"
ln -s "$T/peer/sub/../dumps" "$T/peer/ok-dumps"
chmod 000 "$T/peer/secrets/.env" "$T/peer/volumes" "$T/peer/dumps" "$T/peer/closed"
v=$T/peer/volumes d=$T/peer/dumps
failed=()
for env in dev prod; do
	for case in "file-dot|does not exist, so checking it proves nothing" \
		"file-dotdot|does not exist, so checking it proves nothing" \
		"file-slashes|does not exist, so checking it proves nothing" \
		"missing-dotdot|does not exist, so checking it proves nothing" \
		"closed-dotdot|cannot establish what $T/peer/closed-dotdot"; do
		IFS='|' read -r name want <<<"$case"
		for args in --dry-run --check-isolation; do
			LOREM_PEER_PATHS="$T/peer/$name $v $d" STUB_PROJECT="community-$env" \
				STUB_PS="community-$env community-$env" standalone "$args"
			((rc == 2)) && out_has "$want" && ! out_has 'separated:' && ! out_has 'isolated:' ||
				failed+=("$env $name $args rc=$rc" "$(cat "$T/out")")
		done
	done
	LOREM_PEER_PATHS="$T/peer/ok-secrets $T/peer/ok-volumes $T/peer/ok-dumps" STUB_PROJECT="community-$env" \
		STUB_PS="community-$env community-$env" standalone --check-isolation
	((rc == 0)) && out_has '3 peer path(s) unreadable' || failed+=("$env valid links rc=$rc" "$(cat "$T/out")")
done
if ((${#failed[@]} == 0)); then
	ok 'isolation: a link the kernel cannot resolve refuses; links that resolve to the three resources pass'
else
	bad 'isolation: a link the kernel cannot resolve refuses; links that resolve to the three resources pass' \
		"${failed[@]}"
fi
chmod 755 "$T/peer/closed"
cleanup

# Compose resolves the secrets and dumps paths from core's directory, so a path
# that reads differently from elsewhere is refused before anything inspects it.
fixture
mkdir -m 700 "$T/host/dumps"
echo /dumps >>"$T/host/.git/info/exclude"
failed=()
for case in "LOREM_BACKUP_DIR|../dumps" "LOREM_BACKUP_DIR|$T/host/core/../dumps" "LOREM_SECRETS_DIR|../../secrets"; do
	IFS='|' read -r var value <<<"$case"
	for args in --dry-run --check-isolation; do
		env PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" "$var=$value" \
			"$T/host/core/deploy/deploy.sh" "$args" </dev/null >"$T/out" 2>&1
		rc=$?
		((rc == 4)) && out_has "$var is '$value', which is not a normalized absolute path" ||
			failed+=("$var=$value $args rc=$rc" "$(cat "$T/out")")
	done
done
STUB_DAEMON_ROOT_ONLY=1 STUB_SUDO_RC=0 LOREM_DOCKER_MODE=sudo LOREM_BACKUP_DIR=../dumps pinned --dry-run
if ((${#failed[@]} == 0)) && ((rc == 4)) && out_has "LOREM_BACKUP_DIR is '../dumps'"; then
	ok 'paths: a relative or dotted secrets or dumps path refuses, rootless and sudo alike'
else
	bad 'paths: a relative or dotted secrets or dumps path refuses, rootless and sudo alike' \
		"${failed[@]}" "sudo rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------ forced command ----

# What sshd runs for a CI key: forced-command.sh in the pinned checkout's core,
# with the client's request in SSH_ORIGINAL_COMMAND.
forced() {
	local mode=$1 request=$2
	PATH="$T/bin:$PATH" LOREM_SECRETS_DIR="$T/secrets" SSH_ORIGINAL_COMMAND="$request" \
		"$T/host/core/deploy/forced-command.sh" "$mode" </dev/null >"$T/out" 2>&1
	rc=$?
}

fixture
g "$T/site-src" checkout --quiet -b topic
echo 'unmerged' >"$T/site-src/UNMERGED"
g "$T/site-src" add UNMERGED
g "$T/site-src" commit --quiet -m 'off main'
g "$T/site-src" push --quiet origin topic
off=$(sha "$T/site-src")
before=$(sha "$T/host")
forced production "$off"
if ((rc == 2)) && out_has 'is not reachable from origin/main' && [[ $(sha "$T/host") == "$before" ]] &&
	! grep -qE ' (build|run) ' "$T/docker.log"; then
	ok 'forced command: production refuses a commit off origin/main through deploy.sh, before anything builds'
else
	bad 'forced command: production refuses a commit off origin/main through deploy.sh, before anything builds' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
g "$T/site-src" checkout --quiet main
echo 'merged' >"$T/site-src/MERGED"
g "$T/site-src" add MERGED
g "$T/site-src" commit --quiet -m 'on main'
g "$T/site-src" push --quiet origin main
want=$(sha "$T/site.git" main)
forced production "$want"
if ((rc == 0)) && [[ $(sha "$T/host") == "$want" && $(cat "$T/built-sha") == "$want" ]]; then
	ok 'forced command: production deploys the commit on origin/main it was given'
else
	bad 'forced command: production deploys the commit on origin/main it was given' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
before=$(sha "$T/host")
forced dev "$(sha "$T/site.git" main)"
dev_arg_rc=$rc
dev_arg_out=$(cat "$T/out")
forced dev ''
if ((dev_arg_rc == 1)) && [[ $dev_arg_out == *'the dev key takes no command'* ]] &&
	((rc == 0)) && [[ $(cat "$T/built-sha") == $(sha "$T/site.git" main) ]]; then
	ok 'forced command: dev refuses an argument and deploys origin/main without one'
else
	bad 'forced command: dev refuses an argument and deploys origin/main without one' \
		"with an argument rc=$dev_arg_rc: $dev_arg_out" "without rc=$rc" "$(cat "$T/out")"
fi
cleanup

# A rollback request steps production back to the commit the last deploy
# replaced, and only when the caller named that commit.
fixture
first=$(sha "$T/host")
echo 'merged' >"$T/site-src/MERGED"
g "$T/site-src" add MERGED
g "$T/site-src" commit --quiet -m 'on main'
g "$T/site-src" push --quiet origin main
second=$(sha "$T/site.git" main)
forced production "$second"
forward_rc=$rc
forced production "rollback $second"
wrong_rc=$rc
wrong_out=$(cat "$T/out")
wrong_at=$(sha "$T/host")
forced production "rollback $first"
back_rc=$rc
back_at=$(sha "$T/host")
built=$(cat "$T/built-sha")
forced production "rollback $first"
again_rc=$rc
again_out=$(cat "$T/out")
if ((forward_rc == 0 && wrong_rc == 2 && back_rc == 0 && again_rc == 2)) &&
	[[ $wrong_out == *"not the requested $second"* && $wrong_at == "$second" ]] &&
	[[ $back_at == "$first" && $built == "$first" ]] &&
	[[ $again_out == *"not the requested $first"* && $(sha "$T/host") == "$first" ]]; then
	ok 'forced command: production rolls back one deploy, only to the commit it names, and no further'
else
	bad 'forced command: production rolls back one deploy, only to the commit it names, and no further' \
		"forward rc=$forward_rc, wrong rc=$wrong_rc at $wrong_at, back rc=$back_rc at $back_at built $built, again rc=$again_rc" \
		"$wrong_out" "$again_out"
fi
cleanup

fixture
before=$(sha "$T/host")
tip=$(sha "$T/site.git" main)
failed=()
for request in "rollback ${tip:0:39}" "rollback  $tip" "Rollback $tip" "rollback $tip; true" "rollback" "rollback --ref $tip" " rollback $tip"; do
	: >"$T/docker.log"
	forced production "$request"
	((rc == 1)) && out_has "or 'rollback <SHA>', and nothing else" && [[ $(sha "$T/host") == "$before" ]] && [[ ! -s $T/docker.log ]] ||
		failed+=("request '$request' rc=$rc" "$(cat "$T/out")")
done
forced dev "rollback $tip"
((rc == 1)) && out_has 'the dev key takes no command' || failed+=("dev rollback rc=$rc" "$(cat "$T/out")")
if ((${#failed[@]} == 0)); then
	ok 'forced command: a malformed rollback request, or one on the dev key, is refused before anything runs'
else
	bad 'forced command: a malformed rollback request, or one on the dev key, is refused before anything runs' "${failed[@]}"
fi
cleanup

# An authorized_keys line naming deploy.sh itself, as hosts carried before
# forced-command.sh, still gets the client's request in SSH_ORIGINAL_COMMAND.
direct() {
	local request=$1
	shift
	SSH_ORIGINAL_COMMAND="$request" pinned "$@"
}

fixture
promoted=$(sha "$T/site.git" main)
echo newer >"$T/site-src/NEWER"
g "$T/site-src" add NEWER
g "$T/site-src" commit --quiet -m newer
g "$T/site-src" push --quiet origin main
direct "$promoted" --yes
if ((rc == 0)) && [[ $(cat "$T/built-sha") == "$promoted" && $(sha "$T/host") == "$promoted" ]]; then
	ok 'direct key line: deploy.sh deploys the requested commit, not the newer tip of origin/main'
else
	bad 'direct key line: deploy.sh deploys the requested commit, not the newer tip of origin/main' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

fixture
before=$(sha "$T/host")
tip=$(sha "$T/site.git" main)
failed=()
for request in "$(tr a-f A-F <<<"$tip")" "${tip:0:39}" "${tip}0" "$tip; true" "--ref $tip" 'origin/main' ' '; do
	: >"$T/docker.log"
	direct "$request" --yes
	((rc == 1)) && out_has 'is not a full commit SHA' && [[ $(sha "$T/host") == "$before" ]] && [[ ! -s $T/docker.log ]] ||
		failed+=("request '$request' rc=$rc" "$(cat "$T/out")")
done
direct "$tip" --yes --rollback
((rc == 1)) && out_has '--rollback is refused' || failed+=("rollback rc=$rc" "$(cat "$T/out")")
direct "$tip" --yes --ref origin/main
((rc == 1)) && out_has 'name different commits' || failed+=("mismatched --ref rc=$rc" "$(cat "$T/out")")
direct "$tip" --yes --ref "$tip"
((rc == 0)) && [[ $(cat "$T/built-sha") == "$tip" ]] || failed+=("matching --ref rc=$rc" "$(cat "$T/out")")
direct "rollback $tip" --yes --ref "$tip"
((rc == 1)) && out_has 'is refused with a rollback' || failed+=("rollback with --ref rc=$rc" "$(cat "$T/out")")
direct "rollback $tip" --yes --rollback --expect "$(tr 0-9a-f 1-9a-f0 <<<"$tip")"
((rc == 1)) && out_has 'name different commits' || failed+=("rollback with another --expect rc=$rc" "$(cat "$T/out")")
pinned --yes --expect "$tip"
((rc == 1)) && out_has '--expect is only meaningful with --rollback' || failed+=("--expect alone rc=$rc" "$(cat "$T/out")")
pinned --yes --rollback --expect "${tip:0:12}"
((rc == 1)) && out_has '--expect takes a full commit SHA' || failed+=("short --expect rc=$rc" "$(cat "$T/out")")
if ((${#failed[@]} == 0)); then
	ok 'direct key line: a request that is not one full SHA, or that disagrees with --ref or --rollback, is refused before anything runs'
else
	bad 'direct key line: a request that is not one full SHA, or that disagrees with --ref or --rollback, is refused before anything runs' "${failed[@]}"
fi
cleanup

# --------------------------------------------------------------- dev data ----

# A pinned host whose own deploy.env says what it is, and a site commit carrying
# the tracked dev settings, fetched by the deploy under test.
declare_host() {
	printf 'deploy/deploy.env\n' >>"$(g "$T/host/core" rev-parse --absolute-git-dir)/info/exclude"
	printf '%s' "$1" >"$T/host/core/deploy/deploy.env"
}
site_settings() {
	mkdir -p "$T/site-src/deploy"
	printf '%s' "$1" >"$T/site-src/deploy/dev.env"
	g "$T/site-src" add deploy/dev.env
	g "$T/site-src" commit --quiet -m 'dev settings'
	g "$T/site-src" push --quiet origin main
}
DEV_SETTINGS=$'LOREM_ENVIRONMENT=dev\nSITE_GATE=password\nSITE_GATE_PASSWORD=tester\n'

fixture
declare_host 'LOREM_ENVIRONMENT=dev
COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml
'
site_settings "$DEV_SETTINGS"
STUB_GATE=1 pinned
# Every call after the checkout: the run's first config check precedes the fetch.
after_checkout=$(sed '1,/ config --quiet/d' "$T/docker.log")
layered=$(grep -c -- "/deploy/dev.env --env-file $T/secrets/.env " <<<"$after_checkout")
calls=$(grep -c -- ' compose ' <<<"$after_checkout")
if ((rc == 0)) && ((calls > 4 && layered == calls)) && out_has 'gate: on' &&
	grep -q -- ' run --rm -e LOREM_ENVIRONMENT=dev migrate pnpm exec tsx scripts/seed.ts --reset' "$T/docker.log"; then
	ok 'dev: the settings a deploy fetches sit under the secrets file in every compose call it makes'
else
	bad 'dev: the settings a deploy fetches sit under the secrets file in every compose call it makes' \
		"rc=$rc layered=$layered of $calls" "$(cat "$T/out")" "$(cat "$T/docker.log")"
fi
cleanup

# The tracked settings reach the containers only through the overlay, so a dev
# host that leaves it out would check values its app never receives.
fixture
declare_host 'LOREM_ENVIRONMENT=dev
'
site_settings "$DEV_SETTINGS"
STUB_GATE=1 pinned
if ((rc == 4)) && out_has 'The tracked dev settings do not reach the lorem-host container' &&
	! grep -q -- '--profile migrate run' "$T/docker.log" && ! grep -q -- 'seed.ts' "$T/docker.log"; then
	ok 'dev: tracked settings that compose would not hand the containers stop the deploy before the migration'
else
	bad 'dev: tracked settings that compose would not hand the containers stop the deploy before the migration' \
		"rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Preflight reads what compose hands the app, so a key the app never receives
# fails here whatever file it was written in, and any spelling of the Mailpit
# host is refused on production.
fixture
failed=()
printf 'ORIGIN=\n' >>"$T/secrets/.env"
pinned --dry-run
((rc == 4)) && out_has 'Required key(s) absent or empty: ORIGIN' || failed+=("empty ORIGIN rc=$rc" "$(cat "$T/out")")
cp "$T/secrets/.env" "$T/secrets/.env.orig"
# shellcheck disable=SC2016 # the reference is for compose to resolve
printf 'ORIGIN=https://www.example.org\nSESSION_SECRET=fixture-secret-17\nRELAY=MailPit\nSMTP_HOST="${RELAY}.internal"\n' >>"$T/secrets/.env"
pinned --dry-run
((rc == 4)) && out_has 'SMTP_HOST resolves to the dev capture inbox' || failed+=("interpolated rc=$rc" "$(cat "$T/out")")
! out_has 'fixture-secret-17' || failed+=('a secret reached the output')
if ((${#failed[@]} == 0)); then
	ok 'config: preflight reads the values compose resolves for the app'
else
	bad 'config: preflight reads the values compose resolves for the app' "${failed[@]}"
fi
cleanup

# The resolved values travel to the checks as tab-separated records, so a value
# holding a delimiter would reach them shifted or split. Whitespace the SMTP
# client trims but that is not a delimiter still carries the host to the match.
fixture
failed=()
cp "$T/secrets/.env" "$T/secrets/.env.orig"
for line in 'SMTP_HOST="\tmailpit"' 'SMTP_HOST="mailpit\t"' 'SMTP_HOST="relay\nmailpit"' \
	'SMTP_HOST="mailpit\r"' 'ORIGIN="https://www.example.org\t"'; do
	printf '%s\n' 'SESSION_SECRET=fixture-secret-17' "$line" >>"$T/secrets/.env"
	pinned --dry-run
	((rc == 4)) && out_has 'holds a control character' || failed+=("$line rc=$rc" "$(cat "$T/out")")
	! out_has 'fixture-secret-17' || failed+=("$line: a secret reached the output")
	cp "$T/secrets/.env.orig" "$T/secrets/.env"
done
for line in 'SMTP_HOST="  mailpit  "' $'SMTP_HOST=" mailpit "'; do
	printf '%s\n' "$line" >>"$T/secrets/.env"
	pinned --dry-run
	((rc == 4)) && out_has 'SMTP_HOST resolves to the dev capture inbox' || failed+=("$line rc=$rc" "$(cat "$T/out")")
	cp "$T/secrets/.env.orig" "$T/secrets/.env"
done
if ((${#failed[@]} == 0)); then
	ok 'config: a value the checks cannot read intact is refused, and trimmed padding still names Mailpit'
else
	bad 'config: a value the checks cannot read intact is refused, and trimmed padding still names Mailpit' "${failed[@]}"
fi
cleanup

# Either skip flag would let a dev deploy reach the reset without the check it
# skips, so both refuse before anything is fetched; production keeps them.
fixture
declare_host 'LOREM_ENVIRONMENT=dev
'
failed=()
for flag in --no-migrate --no-verify; do
	: >"$T/docker.log"
	before=$(sha "$T/host")
	pinned "$flag"
	((rc == 1)) && out_has 'refused on dev' && [[ ! -s $T/docker.log && $(sha "$T/host") == "$before" ]] ||
		failed+=("$flag rc=$rc" "$(cat "$T/out")")
done
if ((${#failed[@]} == 0)); then
	ok 'dev: --no-migrate and --no-verify refuse before anything runs'
else
	bad 'dev: --no-migrate and --no-verify refuse before anything runs' "${failed[@]}"
fi
cleanup

fixture
declare_host 'LOREM_ENVIRONMENT=dev
'
site_settings $'LOREM_ENVIRONMENT=production\nSITE_GATE=off\n'
pinned
if ((rc == 4)) && out_has 'sets LOREM_ENVIRONMENT=production, not dev' &&
	! grep -q -- '--profile migrate run' "$T/docker.log"; then
	ok 'dev: fetched settings that declare production stop the deploy before the migration'
else
	bad 'dev: fetched settings that declare production stop the deploy before the migration' \
		"rc=$rc" "$(cat "$T/out")"
fi
cleanup

# Production checks out the same site repository, settings file and all.
for host_env in '' 'LOREM_ENVIRONMENT=production
'; do
	fixture
	site_settings "$DEV_SETTINGS"
	[[ -z $host_env ]] || declare_host "$host_env"
	LOREM_ENVIRONMENT=dev pinned
	if ((rc == 0)) && ! grep -q -- 'dev.env' "$T/docker.log" && ! grep -q -- 'seed.ts' "$T/docker.log" &&
		out_has 'gate: off'; then
		ok "production (${host_env:-no declaration}): no dev settings and no reset, whatever the shell exports"
	else
		bad "production (${host_env:-no declaration}): no dev settings and no reset, whatever the shell exports" \
			"rc=$rc" "$(cat "$T/out")"
	fi
	cleanup
done

fixture
failed=()
for line in 'SMTP_HOST=mailpit' 'SMTP_HOST="Lorem-Dev-Mailpit"' 'COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml'; do
	cp "$T/secrets/.env" "$T/secrets/.env.orig"
	printf '%s\n' "$line" >>"$T/secrets/.env"
	pinned --dry-run
	((rc == 4)) && out_has 'not dev' || failed+=("$line rc=$rc" "$(cat "$T/out")")
	mv "$T/secrets/.env.orig" "$T/secrets/.env"
done
declare_host 'COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml
'
pinned --dry-run
((rc == 4)) && out_has 'COMPOSE_FILE loads deploy/mailpit.compose.yml' || failed+=("deploy.env rc=$rc" "$(cat "$T/out")")
if ((${#failed[@]} == 0)); then
	ok 'production: mail or an overlay naming Mailpit is refused before anything runs'
else
	bad 'production: mail or an overlay naming Mailpit is refused before anything runs' "${failed[@]}"
fi
cleanup

fixture
declare_host 'LOREM_ENVIRONMENT=dev
'
STUB_RESET_RC=1 pinned
if ((rc == 8)) && out_has 'The dev data reset failed'; then
	ok 'dev: a failed reset fails the deploy with its own exit code'
else
	bad 'dev: a failed reset fails the deploy with its own exit code' "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# ------------------------------------------------------ config recovery ----

# A tracked override in the site carrying the mail host, as a site would commit
# it; mailpit is the value production refuses.
site_mail() {
	mkdir -p "$T/site-src/deploy"
	printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: %s\n' "$1" >"$T/site-src/deploy/site.compose.yml"
	g "$T/site-src" add deploy/site.compose.yml
	g "$T/site-src" commit --quiet -m "mail via $1"
	g "$T/site-src" push --quiet origin main
}

# A refusal after the move puts back the tree, core and every record the move
# wrote, in each layout and on dev, so the next run starts where this one did.
fixture
failed=()
mkdir -p "$T/core-src/deploy/site"
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: smtp.example.test\n' >"$T/core-src/deploy/site/mail.compose.yml"
commit_core 'standalone mail override'
g "$T/alone" pull --quiet --ff-only
printf 'COMPOSE_FILE=docker-compose.yml:deploy/site/mail.compose.yml\n' >>"$T/secrets/.env"
before=$(sha "$T/alone")
printf 'services:\n  lorem-host:\n    environment:\n      SMTP_HOST: mailpit\n' >"$T/core-src/deploy/site/mail.compose.yml"
commit_core 'standalone mail via mailpit'
standalone
((rc == 4)) && out_has 'work tree back at' && [[ $(sha "$T/alone") == "$before" ]] &&
	[[ $(g "$T/alone" symbolic-ref --short HEAD) == main ]] && ! grep -q -- '--profile migrate run' "$T/docker.log" &&
	[[ ! -e $T/alone/.git/lorem-deploy/prior-commit ]] || failed+=("standalone rc=$rc" "$(cat "$T/out")")
cleanup

fixture
declare_host 'LOREM_ENVIRONMENT=dev
COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml
'
site_settings "$DEV_SETTINGS"
STUB_GATE=1 pinned
first_rc=$rc
before=$(sha "$T/host")
before_core=$(sha "$T/host/core")
prior=$(cat "$T/host/.git/lorem-deploy/prior-commit")
site_settings $'LOREM_ENVIRONMENT=production\nSITE_GATE=password\nSITE_GATE_PASSWORD=tester\n'
pin v0.1.1
: >"$T/docker.log"
STUB_GATE=1 pinned
((first_rc == 0 && rc == 4)) && out_has 'not dev' && [[ $(sha "$T/host") == "$before" && $(sha "$T/host/core") == "$before_core" ]] &&
	[[ $(cat "$T/host/.git/lorem-deploy/prior-commit") == "$prior" && ! -e $T/host/.git/lorem-deploy/core-transition ]] &&
	! grep -q -- 'seed.ts' "$T/docker.log" || failed+=("dev rc=$first_rc/$rc" "$(cat "$T/out")")
if ((${#failed[@]} == 0)); then
	ok 'config: a refused target restores the tree, core and records, standalone and on dev'
else
	bad 'config: a refused target restores the tree, core and records, standalone and on dev' "${failed[@]}"
fi
cleanup

# The project is the target's, so its isolation refusal comes after the move, and
# leaves the tree where the refusal of any other target setting leaves it.
fixture
before=$(sha "$T/alone")
echo 'next' >"$T/core-src/NEXT"
commit_core 'next release'
STUB_PS=$'lorem-host lorem-host\ncommunity-prod prod' standalone
if ((rc == 2)) && out_has "container community-prod, of project 'prod', not 'lorem-host'" &&
	out_has 'work tree back at' && [[ $(sha "$T/alone") == "$before" ]] && no_build &&
	[[ ! -e $T/alone/.git/lorem-deploy/prior-commit ]]; then
	ok "isolation: a target whose project the daemon contradicts is refused and the tree restored"
else
	bad "isolation: a target whose project the daemon contradicts is refused and the tree restored" "rc=$rc" "$(cat "$T/out")"
fi
cleanup

# A refused tree can still be on disk (a run killed before it could restore, a
# pull by hand). It refuses itself, but neither --rollback nor a corrected
# commit is held to its verdict: each target is checked after the move.
fixture
failed=()
printf 'COMPOSE_FILE=docker-compose.yml:../deploy/site.compose.yml\n' >>"$T/secrets/.env"
site_mail smtp.example.test
g "$T/host" pull --quiet --ff-only
base=$(sha "$T/host")
site_mail relay.example.test
pinned
deployed_rc=$rc
site_mail mailpit
g "$T/host" pull --quiet --ff-only
: >"$T/docker.log"
pinned
((deployed_rc == 0 && rc == 4)) && out_has 'SMTP_HOST resolves to the dev capture inbox' &&
	! grep -q -- '--profile migrate run' "$T/docker.log" || failed+=("same target rc=$deployed_rc/$rc" "$(cat "$T/out")")
pinned --rollback --dry-run
((rc == 0)) && out_has 'is checked after the fast-forward' || failed+=("dry-run rc=$rc" "$(cat "$T/out")")
: >"$T/docker.log"
pinned --rollback
((rc == 0)) && [[ $(sha "$T/host") == "$base" ]] && grep -q -- ' up -d' "$T/docker.log" ||
	failed+=("rollback rc=$rc" "$(cat "$T/out")")
cleanup

fixture
printf 'COMPOSE_FILE=docker-compose.yml:../deploy/site.compose.yml\n' >>"$T/secrets/.env"
site_mail smtp.example.test
site_mail mailpit
g "$T/host" pull --quiet --ff-only
site_mail smtp.example.test
repaired=$(sha "$T/site-src")
pinned
((rc == 0)) && [[ $(sha "$T/host") == "$repaired" ]] || failed+=("forward rc=$rc" "$(cat "$T/out")")
if ((${#failed[@]} == 0)); then
	ok 'config: a refused tree on disk refuses itself but not a rollback or a corrected commit'
else
	bad 'config: a refused tree on disk refuses itself but not a rollback or a corrected commit' "${failed[@]}"
fi
cleanup

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
