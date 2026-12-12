#!/usr/bin/env bash
#
# Deploy lorem-host on the host that runs it.
#
# Two layouts, decided once below and read by every later step. Standalone: the
# checkout this script sits in is the one to deploy. Pinned: this script's
# checkout is core, held as a git submodule inside a site's repository, and the
# site's repository is the one fetched, checked and fast-forwarded, with core
# following the commit it records.
#
# Runs where the container runs, because that is the only machine where the
# compose network, the secrets file and the published port all exist. It does
# NOT run the test gate: a deploy host is not assumed to carry Node 22 or pnpm
# (see docs/deployment.md, Migrations), so `pnpm check` and `pnpm test` belong on a developer
# machine or in CI. What this enforces instead is that the commit being deployed
# is reachable from origin/main, which means it went through a pull request.
#
# The ordering is not arbitrary. Everything that can fail without touching the
# running site fails first: the fetch, the fast-forward check, the secrets
# validation. Only then does the migration run, and only after it exits zero
# does the container restart. A deploy that dies before the migration step has
# changed nothing a visitor could notice.
#
#   deploy/deploy.sh              # interactive
#   deploy/deploy.sh --yes        # automation (implied when stdin is not a TTY)
#   deploy/deploy.sh --dry-run    # print the plan, change nothing
#   deploy/deploy.sh --rollback   # back to the commit this last replaced
#   deploy/deploy.sh --check-isolation   # audit this account, change nothing
#
# Exit codes are distinct so a caller can tell what went wrong without parsing
# prose: 1 usage, 2 precondition, 3 fetch/auth, 4 config, 5 migration,
# 6 build or start, 7 post-deploy verification, 8 dev data reset.

set -euo pipefail

# Bash reads a script by byte offset as it goes, and this script rewrites itself:
# a deploy whose range touches deploy/deploy.sh replaces the file underneath the
# running process at `checkout_target`. Every later read then lands at an offset
# that means something different, which is a syntax error at best and the wrong
# command at worst. So run from a copy nothing will touch.
#
# The copy does not make the new logic take effect on the run that fetched it —
# the function bodies were parsed from the old file before the fast-forward, and
# no arrangement fixes that, because code cannot run before it is fetched. What
# it fixes is the corruption. When deploy.sh itself changes, the deploy reports
# so and the next run is the one that behaves differently.
if [[ -z ${LOREM_DEPLOY_SNAPSHOT:-} ]]; then
	LOREM_DEPLOY_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
	export LOREM_DEPLOY_ROOT
	export LOREM_DEPLOY_SNAPSHOT=1
	snapshot=$(mktemp "${TMPDIR:-/tmp}/lorem-deploy.XXXXXX") || exit 1
	cat -- "${BASH_SOURCE[0]}" >"$snapshot" || {
		rm -f -- "$snapshot"
		exit 1
	}
	exec bash "$snapshot" "$@"
fi

# Unlink the snapshot now rather than on exit: bash holds the descriptor open, so
# it keeps reading fine, and this way no interrupt or failure path can leave a
# copy behind in /tmp. Gated on the sentinel the re-exec sets, because reaching
# here any other way means $0 is the checkout's own file.
if [[ -n ${LOREM_DEPLOY_SNAPSHOT:-} ]]; then
	rm -f -- "$0"
fi
unset LOREM_DEPLOY_SNAPSHOT

# ---------------------------------------------------------------- layout ----

# Asked of git rather than inferred from directory names: a superproject is the
# repository that records this checkout as a submodule, wherever either sits.
# CORE_ROOT is where the Dockerfile, the compose file and this script live;
# REPO_ROOT is what gets deployed. CORE_PATH is core's path inside REPO_ROOT,
# empty when the two are one repository.
CORE_ROOT=$LOREM_DEPLOY_ROOT
super=$(git -C "$CORE_ROOT" rev-parse --show-superproject-working-tree 2>/dev/null || true)
if [[ -n $super ]]; then
	LAYOUT=pinned
	REPO_ROOT=$super
	core_top=$(git -C "$CORE_ROOT" rev-parse --show-toplevel)
	CORE_PATH=${core_top#"$super"/}
else
	LAYOUT=standalone
	REPO_ROOT=$CORE_ROOT
	CORE_PATH=''
fi
# The core commit this process was started from, which is where its snapshot of
# this script came from (preflight refuses a core tree that differs from it).
# The core range a deploy performs runs from here, not from the parent's commit:
# a run that resumes a stopped sync, or advances past one, starts with the
# parent already naming a newer core than the one checked out.
CORE_START=$(git -C "$CORE_ROOT" rev-parse HEAD)
readonly LAYOUT REPO_ROOT CORE_ROOT CORE_PATH CORE_START
unset super core_top

# Where this host is, as opposed to what to deploy: install paths, the publish
# address, the project name. Read before the constants below so they can default
# through it, and exported rather than merely set, because `docker compose`
# substitutes from the environment and would otherwise resolve a different
# secrets path than this script checks. Absent on a host that runs the defaults,
# which is why it is not an error.
if [[ -f "$LOREM_DEPLOY_ROOT/deploy/deploy.env" ]]; then
	set -a
	# shellcheck disable=SC1091
	. "$LOREM_DEPLOY_ROOT/deploy/deploy.env"
	set +a
fi

readonly E_USAGE=1 E_PRECONDITION=2 E_FETCH=3 E_CONFIG=4
readonly E_MIGRATE=5 E_START=6 E_VERIFY=7 E_RESET=8

# What this deployment is, as deploy.env declares it and nothing else does. Read
# in a subshell that starts with the variable unset, so a value exported in an
# operator's shell or a CI runner cannot turn production into dev: on dev a
# deploy deletes every member and loads a tracked settings file.
DEPLOY_ENVIRONMENT=$(
	unset LOREM_ENVIRONMENT
	if [[ -f "$LOREM_DEPLOY_ROOT/deploy/deploy.env" ]]; then
		# shellcheck disable=SC1091
		. "$LOREM_DEPLOY_ROOT/deploy/deploy.env" >/dev/null 2>&1
	fi
	printf '%s' "${LOREM_ENVIRONMENT:-}"
)
readonly DEPLOY_ENVIRONMENT

# The same defaults docker-compose.yml substitutes, so a host that sets nothing
# gets what it has always had, and one that sets LOREM_SECRETS_DIR moves the
# compose file and this script's checks together.
readonly SECRETS_DIR=${LOREM_SECRETS_DIR:-/data/secrets/lorem-host}
readonly SECRETS_FILE=$SECRETS_DIR/.env
# Split from the app's on purpose (see docker-compose.yml), and checked here
# because a deployment that gets the two-file credential split wrong starts a
# database the app cannot authenticate against.
readonly PG_SECRETS_FILE=$SECRETS_DIR/postgres.env
# Prepended to every compose call below, which `compose` runs from CORE_ROOT. sudo's env_reset drops the variables
# exported above, so compose gets them as files instead. deploy/deploy.env goes
# last so its host facts override the secrets file, which is the precedence the
# exported environment gives them when no sudo is involved.
#
# Keep secrets out of docker-compose.yml substitutions: a `${SMTP_PASSWORD}` there
# would resolve into `docker compose config` output.
COMPOSE_BASE=(--env-file "$SECRETS_FILE")
[[ -f "$LOREM_DEPLOY_ROOT/deploy/deploy.env" ]] &&
	COMPOSE_BASE+=(--env-file "$LOREM_DEPLOY_ROOT/deploy/deploy.env")
readonly COMPOSE_BASE
# A dev deployment prepends its tracked settings file once check_config has
# validated it (layer_dev_settings), so it sits under both files above.
COMPOSE=("${COMPOSE_BASE[@]}")
# Must match the service key in docker-compose.yml: `compose logs` on a name
# that is not there prints its own error instead of the logs, on the one path
# where the logs are the whole point.
readonly APP_SERVICE=lorem-host
# Probed at whatever compose publishes. 0.0.0.0 is a bind address rather than a
# destination, so the probe walks back to loopback, which is what it means here.
probe_host=${LOREM_BIND_ADDR:-127.0.0.1}
[[ $probe_host == 0.0.0.0 ]] && probe_host=127.0.0.1
readonly PROBE_ORIGIN=http://${probe_host}:${LOREM_HOST_PORT:-5880}
readonly HEALTH_URL=$PROBE_ORIGIN/healthz
readonly SITE_URL=$PROBE_ORIGIN/
readonly HEALTH_TIMEOUT=${LOREM_HEALTH_TIMEOUT:-120}

# Which daemon builds and runs the stack. `rootless`: this account's own dockerd,
# started by its systemd user unit, so the repository's Dockerfile and migration
# run with this account's rights and no more, and the account owns its secrets.
# No sudo is ever invoked. `sudo`: the host's root daemon and root-owned secrets,
# reached through sudo. Whoever controls the deployed commit then controls a
# root-equivalent process, so it is an opt-in, never a fallback.
readonly DOCKER_MODE=${LOREM_DOCKER_MODE:-rootless}
DOCKER=(docker)
PRIV=()
# Set by check_peers: the daemon's containers and the peer paths it proved
# unreadable. Set by check_project: the compose project they must all belong to.
INVENTORY=''
PEERS=()
PROJECT=''


REF=origin/main
REF_GIVEN=0
ASSUME_YES=0
DRY_RUN=0
DO_MIGRATE=1
DO_VERIFY=1
ROLLBACK=0
# The commit a rollback must land on, when the caller named one.
EXPECT=''
QUIET=0
GATE_ON=0
CHECK_ISOLATION=0
# Set by run_migrations and verify_gate when their check ran and passed, never
# when an option skipped it. reset_dev_data requires both.
MIGRATED=0
VERIFIED=0
# Set once checkout_target has moved the tree to the deploy's target.
CHECKED_OUT=0

# ---------------------------------------------------------------- output ----

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
	C_RED=$'\033[31m' C_YELLOW=$'\033[33m' C_GREEN=$'\033[32m' C_DIM=$'\033[2m' C_OFF=$'\033[0m'
else
	C_RED='' C_YELLOW='' C_GREEN='' C_DIM='' C_OFF=''
fi

# Diagnostics go to stderr so stdout stays parseable.
say() { ((QUIET)) || printf '%s\n' "$*" >&2; }
step() { ((QUIET)) || printf '\n%s==>%s %s\n' "$C_GREEN" "$C_OFF" "$*" >&2; }
warn() { printf '%swarning:%s %s\n' "$C_YELLOW" "$C_OFF" "$*" >&2; }

# Every failure names what broke, why, and what to do next. Somebody is reading
# this at 03:00 with the site down.
die() {
	local code=$1
	shift
	printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "$1" >&2
	shift
	for line in "$@"; do printf '       %s\n' "$line" >&2; done
	exit "$code"
}

usage() {
	cat <<'EOF'
Deploy lorem-host from origin/main.

Usage: deploy/deploy.sh [options]

Options:
  -y, --yes         Do not prompt. Implied when stdin is not a TTY.
  -n, --dry-run     Print the plan and exit without changing anything.
      --ref REF     Deploy REF instead of origin/main. Must be reachable
                    from origin/main, so it still went through review.
      --rollback    Redeploy the commit this script last replaced.
      --expect SHA  With --rollback: refuse unless that commit is SHA, so a
                    caller who chose the target never lands somewhere else.
      --no-migrate  Skip the migration step. Only when you know the schema
                    is already current; the app will not tell you if it is not.
                    Refused on dev, whose deploy resets the data afterward.
      --no-verify   Skip the post-deploy checks. Not recommended. Refused on dev.
      --check-isolation
                    Audit this account's isolation from the other
                    environment, sudo included, and exit. Deploys nothing.
  -q, --quiet       Warnings and errors only.
      --no-color    Disable colour. NO_COLOR is honoured too.
  -h, --help        This.

Exit codes:
  0 success   2 precondition   4 config      6 build/start   8 dev reset
  1 usage     3 fetch/auth     5 migration   7 verification
EOF
}

# ------------------------------------------------------------------ args ----

while [[ $# -gt 0 ]]; do
	case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		-n | --dry-run) DRY_RUN=1 ;;
		--ref)
			[[ $# -ge 2 ]] || die $E_USAGE "--ref needs a value." "Example: --ref v1.2.0"
			REF=$2
			REF_GIVEN=1
			shift
			;;
		--rollback) ROLLBACK=1 ;;
		--expect)
			[[ $# -ge 2 ]] || die $E_USAGE "--expect needs a value." "Example: --expect <40-character SHA>"
			EXPECT=$2
			shift
			;;
		--no-migrate) DO_MIGRATE=0 ;;
		--no-verify) DO_VERIFY=0 ;;
		--check-isolation) CHECK_ISOLATION=1 ;;
		-q | --quiet) QUIET=1 ;;
		--no-color) C_RED='' C_YELLOW='' C_GREEN='' C_DIM='' C_OFF='' ;;
		-h | --help)
			usage
			exit 0
			;;
		*) die $E_USAGE "Unknown option: $1" "Run 'deploy/deploy.sh --help'." ;;
	esac
	shift
done

# sshd sets SSH_ORIGINAL_COMMAND only under a forced command, to whatever the
# client asked to run. forced-command.sh parses it into --ref, but an
# authorized_keys line naming this script directly would otherwise drop it and
# deploy the tip of origin/main, while the caller that sent a commit reads the
# exit 0 as that commit deployed. So a request is honored or refused here as
# well, never ignored, whichever line the host carries.
ssh_request=${SSH_ORIGINAL_COMMAND-}
if [[ $ssh_request =~ ^rollback\ ([0123456789abcdef]{40})$ ]]; then
	((REF_GIVEN)) && die $E_USAGE \
		"--ref $REF is refused with a rollback in SSH_ORIGINAL_COMMAND: a rollback returns to the recorded commit." \
		"Nothing was changed."
	[[ -z $EXPECT || $EXPECT == "${BASH_REMATCH[1]}" ]] || die $E_USAGE \
		"--expect $EXPECT and SSH_ORIGINAL_COMMAND $ssh_request name different commits." \
		"Nothing was changed."
	ROLLBACK=1
	EXPECT=${BASH_REMATCH[1]}
elif [[ -n $ssh_request ]]; then
	[[ $ssh_request =~ ^[0123456789abcdef]{40}$ ]] || die $E_USAGE \
		"SSH_ORIGINAL_COMMAND is set and is not a full commit SHA or 'rollback <SHA>', so the commit to deploy is unknown." \
		"A deploy key sends one 40-character lowercase SHA, 'rollback <SHA>', or no command at all. Nothing was changed."
	((ROLLBACK)) && die $E_USAGE \
		"--rollback is refused with a commit in SSH_ORIGINAL_COMMAND: the two name different commits." \
		"Nothing was changed."
	((REF_GIVEN)) && [[ $REF != "$ssh_request" ]] && die $E_USAGE \
		"--ref $REF and SSH_ORIGINAL_COMMAND $ssh_request name different commits." \
		"Nothing was changed."
	REF=$ssh_request
fi

if [[ -n $EXPECT ]]; then
	((ROLLBACK)) || die $E_USAGE "--expect is only meaningful with --rollback." "Nothing was changed."
	[[ $EXPECT =~ ^[0123456789abcdef]{40}$ ]] || die $E_USAGE \
		"--expect takes a full commit SHA, 40 lowercase hex characters." "Nothing was changed."
fi

# A dev deploy ends by emptying the database, and only a build that migrated the
# previous build's data and verified as running may do that. Refused here,
# before anything is fetched or touched, rather than skipping the reset: a
# deploy that silently stopped resetting would leave dev on whatever data the
# last full deploy seeded.
if [[ $DEPLOY_ENVIRONMENT == dev ]] && ! ((DO_MIGRATE && DO_VERIFY)); then
	die $E_USAGE \
		"--no-migrate and --no-verify are refused on dev: deploy/deploy.env sets LOREM_ENVIRONMENT=dev." \
		"Every dev deploy resets the data, and only after the migrations ran and the" \
		"running build verified. Nothing was changed. Run the deploy without them."
fi

# A pipeline or a cron job has nobody to answer the prompt.
[[ -t 0 ]] || ASSUME_YES=1

confirm() {
	((ASSUME_YES)) && return 0
	local reply
	printf '%s [y/N] ' "$1" >&2
	read -r reply || return 1
	[[ $reply == [yY] || $reply == [yY][eE][sS] ]]
}

# Each mutating step is idempotent on its own, so an interrupt between two of
# them leaves nothing half-written and the next run picks up where this stopped.
trap 'printf "\n%sinterrupted%s — nothing further will run.\n" "$C_YELLOW" "$C_OFF" >&2; exit 130' INT TERM

# ------------------------------------------------------------- preflight ----

# Relative to core for the diff, and to REPO_ROOT for the notice, so the notice
# names the file somebody would edit rather than the snapshot this process reads.
readonly SELF_PATH='deploy/deploy.sh'
readonly SELF_SHOWN=${CORE_PATH:+$CORE_PATH/}$SELF_PATH
readonly MIGRATIONS_PATH='src/lib/server/migrations.ts'
# Only a release goes on a site: a core commit between tags has no changelog
# entry and no upgrade promise behind it.
readonly CORE_TAG_PATTERN='^v[0-9]+\.[0-9]+\.[0-9]+$'
SELF_CHANGED=0
CORE_TAG=''
cd "$REPO_ROOT"

core_git() { git -C "$CORE_ROOT" "$@"; }

# Core's commit as a commit of the deployed repository records it. In the
# standalone layout the two are one repository, so it is the commit itself, and
# every core comparison below reads the same either way.
core_at() {
	if [[ $LAYOUT == standalone ]]; then
		git rev-parse --verify --quiet "$1^{commit}"
		return
	fi
	git rev-parse --verify --quiet "$1:$CORE_PATH" || die $E_PRECONDITION \
		"$(git rev-parse --short "$1") records no core at $CORE_PATH." \
		"A pinned deploy needs the submodule in every commit it deploys."
}

# The release tag on a core commit, or nothing.
core_tag_of() {
	core_git tag --points-at "$1" 2>/dev/null | grep -E "$CORE_TAG_PATTERN" | sort -V | tail -1 || true
}

# Run from core's directory, where docker-compose.yml and the Dockerfile are, so
# relative paths in it (the build context, SKIN_DIR) resolve the same in both
# layouts.
compose() { (cd "$CORE_ROOT" && "${DOCKER[@]}" compose "${COMPOSE[@]}" "$@"); }

readonly STATE_DIR="$REPO_ROOT/.git/lorem-deploy"
readonly PRIOR_FILE="$STATE_DIR/prior-commit"
# "<target> <core> <predecessor> <from>": the parent commit a run is moving to,
# the core commit checked out when it started, the release --rollback returns to
# once the move lands, and the parent commit being replaced. Written before the
# parent moves and removed once core is verified at the target's pin, so an
# interrupt on either side of the move leaves a record that says which side:
# HEAD still at <from> means nothing moved, HEAD at <target> means the move
# landed and <predecessor> applies even if prior-commit was never written.
readonly TRANSITION_FILE="$STATE_DIR/core-transition"
# The landed record a pending intent replaced. A run that starts from an
# unfinished transition and is stopped before its own move leaves the parent at
# <from> with the drift the earlier record owns; without that record the drift
# is unexplained, and rollback and retry both refuse it as a dirty tree.
readonly ACCEPTED_FILE="$STATE_DIR/core-transition.accepted"

# The record that owns the current parent/core state: the latest one when its
# move landed, or the one it replaced when the latest is an intent whose parent
# never moved. Fails when neither describes HEAD.
landed_record() {
	[[ -f $TRANSITION_FILE ]] || return 1
	local head file target core predecessor from
	head=$(git rev-parse HEAD)
	for file in "$TRANSITION_FILE" "$ACCEPTED_FILE"; do
		[[ -f $file ]] && read -r target core predecessor from <"$file" || return 1
		if [[ -n $from && $head == "$target" && $target != "$from" ]]; then
			printf '%s %s %s %s\n' "$target" "$core" "$predecessor" "$from"
			return 0
		fi
		[[ $head == "$from" ]] || return 1
	done
	return 1
}

clear_transition() {
	rm -f "$ACCEPTED_FILE" "$TRANSITION_FILE"
}

# Prints the record's field when the parent moved to its target and the run that
# moved it never finished; fails otherwise. A record whose HEAD is anything else
# describes a move that did not happen, and the next move overwrites it.
moved_transition() {
	local record target core predecessor from
	record=$(landed_record) || return 1
	read -r target core predecessor from <<<"$record"
	case $1 in
		core) printf '%s' "$core" ;;
		predecessor) printf '%s' "$predecessor" ;;
	esac
}

# The release --rollback returns to. An unfinished move's record outranks
# prior-commit, which the interrupted run may not have reached.
recorded_prior() {
	moved_transition predecessor && return 0
	[[ -f $PRIOR_FILE ]] && cat "$PRIOR_FILE"
}

# True when the only difference in the work tree is the gitlink drift a stopped
# deploy left behind: the parent at the commit it recorded moving to, core still
# at the commit it recorded leaving, and nothing modified or untracked inside
# core. Anything else (a file edit, a staged gitlink, core moved by hand to a
# third commit) is not this script's to explain and stays a dirty tree.
interrupted_transition() {
	[[ $LAYOUT == pinned ]] || return 1
	local core status
	core=$(moved_transition core) || return 1
	[[ $(core_git rev-parse HEAD) == "$core" ]] || return 1
	status=$(tree_status)
	[[ $status == "1 .M SC.. "*" $CORE_PATH" && $status != *$'\n'* ]] || return 1
	say "  core is at ${core:0:7}, where an earlier deploy to $(git rev-parse --short HEAD) stopped"
	say "  before syncing it; continuing will finish or roll back that transition"
}

# What is actually modified, staged or untracked, whatever the config says to
# show. `submodule.<name>.ignore`, `diff.ignoreSubmodules` and
# `status.showUntrackedFiles` all hide real edits from a plain `git status`, and
# each is a supported setting an operator may have for their own reasons; the
# flags here override every one of them.
tree_status() {
	git -C "${1:-.}" status --porcelain=v2 --ignore-submodules=none --untracked-files=normal
}

# assume-unchanged and skip-worktree tell git to stop looking at a file, so every
# status check above reports it clean whatever it now holds, and an edited
# migration would build under the release's stamp. Clearing either bit is the
# operator's decision, so a deploy refuses the checkout rather than trusting it
# or rewriting their index.
hinted_files() {
	git -C "${1:-.}" ls-files -v | sed -n 's/^[a-zS] //p'
}

# Core is asked directly as well as through the parent's gitlink entry, so the
# answer does not depend on how the parent summarizes a submodule.
dirty_tree() {
	[[ $LAYOUT == standalone || -z $(tree_status "$CORE_ROOT") ]] || return 0
	[[ -n $(tree_status) ]] && ! interrupted_transition
}

# Warms a sudo session when one is needed, so the password prompt (if any) lands
# here rather than between the migration and the restart.
warm_sudo() {
	sudo -n true 2>/dev/null && return 0
	[[ -t 0 ]] || return 1
	say "  sudo password needed for the docker socket and the secrets file"
	sudo -v 2>/dev/null
}

# The tests run this on macOS, whose stat has no -c, and the host is Linux.
# Both read the raw st_mode and keep every permission bit, setuid, setgid and
# sticky included; BSD's '%Lp' drops those, so 1600 would pass for 600.
mode_owner() {
	local raw owner mode
	if read -r raw owner < <(stat -c '%f %u' -- "$1" 2>/dev/null) && [[ $raw =~ ^[0-9a-f]+$ ]]; then
		mode=$((16#$raw))
	elif read -r raw owner < <(stat -f '%p %u' -- "$1" 2>/dev/null) && [[ $raw =~ ^[0-7]+$ ]]; then
		mode=$((8#$raw))
	else
		return 1
	fi
	[[ $owner =~ ^[0-9]+$ ]] || return 1
	printf '%o %s\n' $((mode & 07777)) "$owner"
}

# The object a path names, after symlinks, so two spellings of one file count once.
object_id() {
	stat -L -c '%d:%i' -- "$1" 2>/dev/null || stat -L -f '%d:%i' -- "$1" 2>/dev/null
}

# The whole value has to be accounted for before any entry is examined: entries
# separated by spaces, and no other whitespace or control byte anywhere. A
# newline would end 'read' early and leave the rest unchecked, so a valid first
# line could certify a peer path nobody looked at.
peer_list_parses() {
	local LC_ALL=C
	PEER_LIST_ERROR=
	[[ $1 == *[[:cntrl:]]* ]] || return 0
	PEER_LIST_ERROR="LOREM_PEER_PATHS holds a newline, tab or other control character; it takes three paths separated by spaces on one line, and no path may contain one."
	return 1
}

# A denied path still has to name one resource, or two spellings of one hidden
# directory would cover for a peer nobody examined. Links are followed as far as
# the account can see, so the identity is the last directory it reaches plus the
# names below it: equal for two routes into one hidden directory, and a visible
# link into a hidden one cannot pass as a separate resource.
#
# The walk follows kernel lookup, not string rules: '.', '..' and a trailing
# slash each need the object reached so far to be a directory this account can
# search, so 'file/..' and 'file/' fail here as ENOTDIR does in open(2). The
# result is then checked against the kernel's own lookup of the original path:
# a resolved identity must be the object stat reaches, and a denied one must be
# where stat stops with EACCES. Without that, a refused read on a path that
# names nothing would read as a protected peer file.
#
# Every byte of the path and of each link target reaches the walk: a name may
# hold a newline, which read and command substitution would cut, and an
# identity built from what was left would certify a path nobody examined. Error
# text is matched only at its end, where the errno string sits, because the
# file name printed before it is the peer's to choose.
#
# Sets PEER_ID rather than printing it, so a name ending in a newline survives.
# Returns 1 for a lookup that names nothing (a missing component, or a
# non-directory where one is needed) and 3 where the walk cannot settle it.
peer_identity() {
	local resolved='' c cand target err hops=0 suffix='' parts=() rest=()
	PEER_ID=''
	split_lookup "$1"
	while ((${#parts[@]})); do
		c=${parts[0]} parts=("${parts[@]:1}")
		[[ -z $c ]] && continue
		if [[ $c == / || $c == . || $c == .. ]]; then
			[[ -d ${resolved:-/} ]] || return 1
			[[ $c == / ]] && continue
			[[ -x ${resolved:-/} ]] || return 3
			[[ $c == . ]] || resolved=${resolved%/*}
			continue
		fi
		cand=$resolved/$c
		if [[ -L $cand ]]; then
			((++hops <= 40)) || return 3
			target=$(readlink -n -- "$cand" && printf x) || return 3
			target=${target%x}
			[[ -n $target ]] || return 3
			[[ $target != /* ]] || resolved=''
			rest=("${parts[@]}")
			split_lookup "$target"
			parts+=("${rest[@]}")
		elif err=$(ls -d -- "$cand" 2>&1); then
			resolved=$cand
		elif [[ $err == *[Pp]ermission\ denied ]]; then
			suffix=$c
			for c in "${parts[@]}"; do
				[[ -z $c || $c == . || $c == / ]] && continue
				[[ $c != .. ]] || return 3
				suffix+=/$c
			done
			break
		else
			return 1
		fi
	done
	target=$(object_id "${resolved:-/}") && [[ -n $target ]] || return 3
	if [[ -z $suffix ]]; then
		[[ -e $1 && $(object_id "$1") == "$target" ]] || return 3
	else
		# stat failing rules out an existing leaf that is merely unreadable, so a
		# refused open can only be the lookup stopping at a closed directory.
		# ls is no use here: BSD ls -L falls back to lstat when stat fails.
		[[ ! -e $1 ]] || return 3
		err=$({ : <"$1"; } 2>&1) && return 3
		[[ $err == *[Pp]ermission\ denied ]] || return 3
	fi
	PEER_ID=$target/$suffix
}

# Splits a pathname into parts for peer_identity, by expansion rather than
# read, which stops at the first newline. A trailing slash becomes a '/' part,
# which no file name can be, so the walk still demands a directory.
split_lookup() {
	local s=${1#/}
	parts=()
	while [[ $s == */* ]]; do
		parts+=("${s%%/*}")
		s=${s#*/}
	done
	parts+=("$s")
	[[ $1 != */ || $1 == / ]] || parts+=(/)
}

# Exact membership: a space-joined string would let one identity holding a
# space match part of another.
contains() {
	local needle=$1 item
	shift
	for item; do [[ $item == "$needle" ]] && return 0; done
	return 1
}

# Absolute, with no '.', '..', empty or trailing component: the one spelling
# that names the same object whoever resolves it and from wherever.
normal_path() {
	[[ $1 == /?* && $1 != */ && $1 != *//* && /$1/ != */./* && /$1/ != */../* ]]
}

# Compose resolves a relative env_file or bind source from core's directory and
# this script runs from the deployed checkout, so in the pinned layout a relative
# path would have the checks below inspect one object and compose mount another.
require_own_paths() {
	local var
	for var in LOREM_SECRETS_DIR LOREM_BACKUP_DIR; do
		[[ -z ${!var:-} ]] || normal_path "${!var}" || die $E_CONFIG \
			"$var is '${!var}', which is not a normalized absolute path." \
			"docker compose resolves it from $CORE_ROOT and this script from $REPO_ROOT," \
			"so the two would check and use different paths. Set it to the absolute path in deploy/deploy.env."
	done
}

resolve_rootless() {
	require_own_paths
	local runtime=${XDG_RUNTIME_DIR:-/run/user/$EUID} socket
	if [[ -n ${DOCKER_HOST:-} ]]; then
		[[ $DOCKER_HOST == unix://* ]] || die $E_PRECONDITION \
			"DOCKER_HOST is $DOCKER_HOST, which is not a unix socket." \
			"A rootless daemon listens in this account's runtime directory: unset" \
			"DOCKER_HOST, or set it to unix://$runtime/docker.sock."
		socket=${DOCKER_HOST#unix://}
	else
		socket=$runtime/docker.sock
	fi
	[[ -S $socket ]] || die $E_PRECONDITION \
		"No rootless docker socket at $socket." \
		"This account's own daemon is not running. Start it as this account with" \
		"'systemctl --user enable --now docker' (docs/deployment.md, Rootless accounts)." \
		"To use the host's root daemon through sudo instead, which is the less" \
		"isolated choice, set LOREM_DOCKER_MODE=sudo in deploy/deploy.env."
	export DOCKER_HOST="unix://$socket"

	local security
	security=$(docker info --format '{{range .SecurityOptions}}{{.}} {{end}}' 2>/dev/null) || die $E_PRECONDITION \
		"Cannot reach the docker daemon at $socket." \
		"Check 'systemctl --user status docker' and 'journalctl --user -u docker'."
	# The socket alone proves nothing: a DOCKER_HOST naming the root daemon's
	# socket, reachable through the docker group, passes every check above.
	[[ $security == *name=rootless* ]] || die $E_PRECONDITION \
		"The daemon at $socket is not rootless, so it builds and runs as root." \
		"Point DOCKER_HOST at this account's own daemon, or opt into the root" \
		"daemon with LOREM_DOCKER_MODE=sudo in deploy/deploy.env."
	say "  docker: rootless, $socket"

	local file mode owner
	for file in "$SECRETS_FILE" "$PG_SECRETS_FILE"; do
		[[ -r $file ]] || die $E_CONFIG \
			"Cannot read $file as $(id -un)." \
			"In the rootless layout this account owns its secrets and nothing uses" \
			"sudo. Have the operator run: chown $(id -un): $file && chmod 600 $file"
		read -r mode owner <<<"$(mode_owner "$file")"
		[[ $owner == "$EUID" && $mode == 600 ]] || die $E_CONFIG \
			"$file is mode ${mode:-?}, owner uid ${owner:-?}; expected 600 and uid $EUID." \
			"Another account that can read it can sign in as anyone on this site." \
			"Fix with: chown $(id -un): $file && chmod 600 $file"
	done

	local dumps=${LOREM_BACKUP_DIR:-/var/backups/lorem-host}
	[[ -d $dumps && ! -L $dumps ]] || die $E_CONFIG \
		"The dumps directory $dumps is not a directory." \
		"In the rootless layout this account owns its dumps. As $(id -un): mkdir -m 700 <dir>," \
		"then set LOREM_BACKUP_DIR=<dir> in deploy/deploy.env."
	read -r mode owner <<<"$(mode_owner "$dumps")"
	[[ $owner == "$EUID" && $mode == 700 ]] || die $E_CONFIG \
		"$dumps is mode ${mode:-?}, owner uid ${owner:-?}; expected 700 and uid $EUID." \
		"The dumps hold every member's data, and the backup container writes them as this account." \
		"Fix with: chown $(id -un): $dumps && chmod 700 $dumps"
}

resolve_sudo() {
	require_own_paths
	say "  docker: the host's root daemon, through sudo (LOREM_DOCKER_MODE=sudo)"
	if ! docker info >/dev/null 2>&1; then
		if warm_sudo && sudo docker info >/dev/null 2>&1; then
			DOCKER=(sudo docker)
		else
			die $E_PRECONDITION \
				"Cannot reach the docker daemon, with or without sudo." \
				"LOREM_DOCKER_MODE=sudo needs sudo for docker, or 'sudo -v' first." \
				"The rootless layout needs neither (docs/deployment.md, Rootless accounts)."
		fi
	fi

	if [[ ! -r $SECRETS_FILE ]]; then
		if warm_sudo && sudo test -r "$SECRETS_FILE"; then
			PRIV=(sudo)
		else
			die $E_CONFIG \
				"Cannot read $SECRETS_FILE, with or without sudo." \
				"It is 0600 root:root by design. Check the path exists and that this" \
				"user has sudo; do not loosen the file's mode to work around this."
		fi
	fi
}

resolve_privileges() {
	case $DOCKER_MODE in
		rootless)
			resolve_rootless
			check_peers
			;;
		sudo) resolve_sudo ;;
		*) die $E_CONFIG \
			"LOREM_DOCKER_MODE is '$DOCKER_MODE', which is neither 'rootless' nor 'sudo'." \
			"Leave it unset for rootless, the default." ;;
	esac
}

# Dev and production run as two accounts on one host so that a compromised
# checkout costs one environment. That holds only while each account is shut out
# of the other's files and the other's containers, which is the host's state
# rather than this repository's, so every deploy asks again. Each answer must be
# positive evidence: a docker that cannot list, a compose that cannot name its
# project, or a peer list that names nothing refuses rather than passing.
# LOREM_PEER_PATHS names the other environment's secrets, volumes and dumps.
#
# Split in two because only half of it is the account's. check_peers reads the
# host and runs before anything else. check_project asks compose which project
# the containers must belong to, and compose's answer depends on the tree's
# tracked files and dev's settings layer, so it runs inside check_config: on
# the tree that will start, once that layer is validated. Asked of the tree on
# disk instead, a refused checkout would stop --rollback, and dev's overlay
# could not resolve its password.
check_peers() {
	local wrong=() path

	INVENTORY=$("${DOCKER[@]}" ps -a --format '{{.Names}} {{.Label "com.docker.compose.project"}}') ||
		die $E_PRECONDITION \
			"'docker ps -a' failed on this account's daemon, so nothing shows which containers it holds." \
			"Check 'systemctl --user status docker' and re-run."

	# The list is positional, one path per peer resource, because the evidence
	# has to cover all three: a list that omits the dumps, or names the secrets
	# file twice under different spellings, would certify a peer nobody examined.
	local roles=('secrets file' 'volumes directory' 'dumps directory') seen=() ids=() i role id rc PEER_ID
	PEERS=()
	if peer_list_parses "${LOREM_PEER_PATHS:-}"; then
		read -ra PEERS <<<"${LOREM_PEER_PATHS:-}"
	fi
	if [[ -n ${PEER_LIST_ERROR:-} ]]; then
		wrong+=("$PEER_LIST_ERROR")
	elif ((${#PEERS[@]} == 0)); then
		wrong+=(
			"LOREM_PEER_PATHS is empty, so nothing shows that $(id -un) cannot read the other environment's"
			"secrets, volumes and dumps. Set it in deploy/deploy.env (docs/deployment.md, Rootless accounts).")
	elif ((${#PEERS[@]} != ${#roles[@]})); then
		wrong+=("LOREM_PEER_PATHS names ${#PEERS[@]} path(s); it takes exactly three, in order: the other" \
			"environment's secrets file, volumes directory and dumps directory.")
	fi
	for i in "${!PEERS[@]}"; do
		path=${PEERS[i]} role=${roles[i]:-}
		if [[ $path != /* ]]; then
			wrong+=("$path in LOREM_PEER_PATHS is not an absolute path.")
		elif ! normal_path "$path"; then
			wrong+=("$path in LOREM_PEER_PATHS is not normalized; write it without '.', '..', or repeated or trailing slashes.")
		elif [[ " ${seen[*]-} " == *" $path "* ]]; then
			wrong+=("$path appears more than once in LOREM_PEER_PATHS; each resource needs its own path.")
		else
			seen+=("$path")
			peer_identity "$path" && rc=0 || rc=$?
			id=$PEER_ID
			if ((rc == 1)); then
				# A typo here would otherwise pass for isolation forever.
				wrong+=("$path does not exist, so checking it proves nothing: a component is missing, or a file stands where the path needs a directory. Correct LOREM_PEER_PATHS.")
			elif ((rc != 0)); then
				wrong+=("$(id -un) cannot establish what $path in LOREM_PEER_PATHS names (a link loop, an unreadable link, or '..' below a directory it cannot enter). Name the resource by its plain path.")
			elif contains "$id" ${ids[@]+"${ids[@]}"}; then
				wrong+=("$path is the same file as another entry in LOREM_PEER_PATHS; each resource needs its own path.")
			elif [[ $id != */ ]]; then
				: # Behind a directory this account cannot enter, so nothing below it is reachable.
			elif [[ $role == 'secrets file' ]]; then
				if [[ -d $path ]]; then
					wrong+=("$path is a directory, but the first entry in LOREM_PEER_PATHS is the other environment's secrets file.")
				elif [[ -r $path ]]; then
					wrong+=("$path belongs to the other environment and $(id -un) can read it.")
				fi
			elif [[ -n $role && ! -d $path ]]; then
				wrong+=("$path is not a directory, but entry $((i + 1)) in LOREM_PEER_PATHS is the other environment's $role.")
			elif [[ -r $path || -x $path ]]; then
				# Search permission without read still opens any child whose name is known.
				wrong+=("$path belongs to the other environment and $(id -un) can list or enter it.")
			fi
			[[ -z $id ]] || ids+=("$id")
		fi
	done

	((${#wrong[@]} == 0)) || die $E_PRECONDITION "The isolation check failed for $(id -un):" "${wrong[@]}" \
		"Nothing was changed. Fix the host (docs/deployment.md, Rootless accounts) and re-run."
}

check_project() {
	local wrong=() config name label

	config=$(compose config 2>/dev/null) || die $E_PRECONDITION \
		"'docker compose config' failed, so the project this account deploys is unknown." \
		"Run '${DOCKER[*]} compose ${COMPOSE[*]} config' from $CORE_ROOT to see why."
	# Asked of compose, because COMPOSE_PROJECT_NAME may come from any of the
	# files it reads, and the label is what compose stamped on each container.
	PROJECT=$(sed -n 's/^name: //p' <<<"$config" | head -1)
	[[ -n $PROJECT ]] || die $E_PRECONDITION \
		"'docker compose config' printed no project name." \
		"Compose v2 always prints one; check '${DOCKER[*]} compose version'."

	while read -r name label; do
		[[ -z $name || $label == "$PROJECT" ]] ||
			wrong+=("This account's daemon shows container $name, of project '${label:-none}', not '$PROJECT'.")
	done <<<"$INVENTORY"
	((${#wrong[@]} == 0)) || die $E_PRECONDITION "The isolation check failed for $(id -un):" "${wrong[@]}" \
		"Nothing was changed. Fix the host (docs/deployment.md, Rootless accounts) and re-run."
	say "  separated: only project '$PROJECT' on this daemon, ${#PEERS[@]} peer path(s) unreadable"
}

# The isolation audit, run by hand as each environment's account. It adds the
# one probe a deploy never makes, `sudo -n true`: a deploy that invoked sudo, even
# to prove it fails, would put sudo back on the path rootless exists to take it
# off, and an account outside sudoers mails root an incident on every attempt.
audit_isolation() {
	step "Isolation"
	[[ $EUID -ne 0 ]] || die $E_PRECONDITION "Running as root, which is not isolated from anything." \
		"Run as the environment's own account."
	[[ $DOCKER_MODE == rootless ]] || die $E_PRECONDITION \
		"LOREM_DOCKER_MODE is '$DOCKER_MODE', so this account deploys through the host's root daemon." \
		"Only the rootless layout can be isolated (docs/deployment.md, Rootless accounts)."
	resolve_rootless
	check_peers
	# The checked-out tree, layered as a deploy of it would be: the audit
	# certifies the project this checkout runs.
	check_secrets_readable
	layer_dev_settings
	check_project
	if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
		die $E_PRECONDITION "The isolation check failed for $(id -un):" \
			"'sudo -n true' succeeds, so a deploy from this account can reach root." \
			"Remove its sudoers grant and re-run."
	fi
	say "  isolated: no sudo, only project '$PROJECT' on this daemon, ${#PEERS[@]} peer path(s) unreadable"
}

preflight() {
	step "Preflight"

	[[ $EUID -ne 0 ]] || die $E_PRECONDITION \
		"Refusing to run as root." \
		"The compose stack is owned by the deploying user, and root would" \
		"leave root-owned files in the work tree. Run as that user."

	local missing=()
	for cmd in git docker curl; do
		command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
	done
	((${#missing[@]} == 0)) || die $E_PRECONDITION \
		"Missing required command(s): ${missing[*]}" \
		"This script runs on the deploy host, not a developer machine."

	docker compose version >/dev/null 2>&1 || die $E_PRECONDITION \
		"'docker compose' is unavailable." \
		"The v1 'docker-compose' binary is not a substitute; this uses profiles."

	resolve_privileges

	git rev-parse --git-dir >/dev/null 2>&1 || die $E_PRECONDITION \
		"$REPO_ROOT is not a git checkout." \
		"Expected the deploy checkout, e.g. /srv/community/www, or core's" \
		"submodule inside it."

	[[ -f $CORE_ROOT/docker-compose.yml ]] || die $E_PRECONDITION \
		"No docker-compose.yml in $CORE_ROOT." \
		"This script must live in deploy/ inside core's checkout."

	if [[ $LAYOUT == pinned ]]; then
		say "  layout: pinned, deploying $REPO_ROOT with core at $CORE_PATH"
	else
		say "  layout: standalone, deploying $REPO_ROOT"
	fi

	local hinted
	hinted=$(
		hinted_files
		[[ $LAYOUT == standalone ]] || hinted_files "$CORE_ROOT" | sed "s|^|$CORE_PATH/|"
	)
	if [[ -n $hinted ]]; then
		printf '%s\n' "$hinted" | sed 's/^/  /' >&2
		die $E_PRECONDITION \
			"Git is told not to check the files above (assume-unchanged or skip-worktree)." \
			"An edit to one would build under the release's stamp with nothing reporting it." \
			"Clear the bit with 'git update-index --no-assume-unchanged --no-skip-worktree <path>'" \
			"in the repository that holds it, check what it shows, then re-run."
	fi

	# A dirty tree means somebody edited on the host. Fast-forwarding over it
	# either fails or silently discards their work; both deserve a human.
	if dirty_tree; then
		git status --short --ignore-submodules=none --untracked-files=normal >&2
		[[ $LAYOUT == standalone ]] ||
			core_git status --short --ignore-submodules=none --untracked-files=normal | sed "s|^|  $CORE_PATH: |" >&2
		die $E_PRECONDITION \
			"The work tree has uncommitted changes." \
			"Deploying would fast-forward over them. Commit, stash or discard" \
			"them, and consider why an edit was made on the host at all."
	fi

	local branch
	branch=$(git rev-parse --abbrev-ref HEAD)
	[[ $branch == main || $ROLLBACK -eq 1 ]] || die $E_PRECONDITION \
		"On branch '$branch', not main." \
		"Run: git switch main"

	say "  ${C_DIM}${branch} at $(git rev-parse --short HEAD)${C_OFF}"
}

# ----------------------------------------------------------------- fetch ----

fetch_origin() {
	step "Fetching origin"
	fetch_repo "$REPO_ROOT"
	# Tags as well, because the pin check reads them, and with them the commit
	# of every release this deploy could be asked to put on the site.
	[[ $LAYOUT == standalone ]] || fetch_repo "$CORE_ROOT" --tags
}

fetch_repo() {
	local dir=$1 out
	shift
	if ! out=$(git -C "$dir" fetch --prune "$@" origin 2>&1); then
		if [[ $out == *"Permission denied (publickey)"* ]]; then
			die $E_FETCH \
				"This host cannot read $dir's origin (publickey denied)." \
				"It has no credential of its own, so the fetch only works while a" \
				"human forwards an agent (ssh -A), so it stops when they log out." \
				"Fix: add a read-only deploy key for this host and point the" \
				"user's ssh config at it. Until then, deploy from a forwarded session."
		fi
		printf '%s\n' "$out" >&2
		die $E_FETCH "git fetch failed in $dir." "See the output above."
	fi
}

# ---------------------------------------------------------------- target ----

resolve_target() {
	if ((ROLLBACK)); then
		TARGET=$(recorded_prior) && [[ -n $TARGET ]] || die $E_PRECONDITION \
			"No prior deployment recorded, so there is nothing to roll back to." \
			"This script writes $PRIOR_FILE whenever a deploy moves the work tree."
		git cat-file -e "${TARGET}^{commit}" 2>/dev/null || die $E_PRECONDITION \
			"Recorded commit $TARGET is not in this repository."
		# The caller chose its target from what this host ran before; a record
		# that has since moved, such as after a second deploy or rollback, would
		# otherwise send it somewhere it never looked at.
		[[ -z $EXPECT || $(git rev-parse "${TARGET}^{commit}") == "$EXPECT" ]] || die $E_PRECONDITION \
			"The commit this host last replaced is $TARGET, not the requested $EXPECT." \
			"Nothing was changed. Refresh what production ran before and choose again."
		return
	fi

	TARGET=$(git rev-parse --verify "${REF}^{commit}" 2>/dev/null) || die $E_PRECONDITION \
		"Cannot resolve '$REF' to a commit." \
		"Check the ref name, or drop --ref to deploy origin/main."

	# Reaching origin/main is the only evidence available here that the commit
	# went through review and a green gate, because this host cannot run the
	# tests itself.
	git merge-base --is-ancestor "$TARGET" origin/main 2>/dev/null || die $E_PRECONDITION \
		"$REF is not reachable from origin/main." \
		"Deploying it would put code on the site that no pull request merged." \
		"Merge it first, or fix the ref."

	# A fast-forward to an ancestor of HEAD succeeds without moving, so a
	# checkout carrying a local commit, or a --ref behind it, would build the
	# local tree under TARGET's stamp after the pin check passed on TARGET's
	# core. Every later step reads TARGET as the tree that builds; this is what
	# makes that true.
	local head
	head=$(git rev-parse HEAD)
	git merge-base --is-ancestor "$head" "$TARGET" 2>/dev/null || die $E_PRECONDITION \
		"$(git rev-parse --short "$head") is not an ancestor of $REF ($(git rev-parse --short "$TARGET"))." \
		"The checkout holds commits $REF does not, so a fast-forward cannot reach it." \
		"Inspect 'git log $REF..HEAD' by hand. To go back a release, use --rollback."
}

# Checked against the commit the target records, before anything moves, so a
# refused pin leaves the work tree and the site as they were.
check_core_pin() {
	[[ $LAYOUT == pinned ]] || return 0
	local pin nearest
	pin=$(core_at "$TARGET")
	[[ -n $(core_tag_of "$pin") ]] && return 0
	nearest=$(core_git describe --tags --abbrev=0 --match 'v[0-9]*' "$pin" 2>/dev/null || echo 'none')
	die $E_PRECONDITION \
		"Core is pinned at ${pin:0:12}, which is not a release tag (nearest: $nearest)." \
		"A site deploys tagged core only. Move $CORE_PATH to a v{major}.{minor}.{patch}" \
		"tag in the site's repository, or tag this commit in core first."
}

show_plan() {
	local current
	current=$(git rev-parse HEAD)

	step "Plan"
	if [[ $current == "$TARGET" ]]; then
		say "  Already at $(git rev-parse --short "$TARGET"). Nothing to update."
		say "  ${C_DIM}Continuing anyway: the image, the schema and the secrets file${C_OFF}"
		say "  ${C_DIM}can all have moved without the commit moving.${C_OFF}"
	else
		say "  $(git rev-parse --short "$current") -> $(git rev-parse --short "$TARGET")"
		say ""
		git --no-pager log --oneline --no-decorate "${current}..${TARGET}" 2>/dev/null |
			sed 's/^/    /' >&2 || true
	fi

	local core_from=$CORE_START core_to
	core_to=$(core_at "$TARGET")
	if [[ $LAYOUT == pinned && $core_from != "$core_to" ]]; then
		say ""
		say "  core ${core_from:0:7} -> ${core_to:0:7} ($(core_tag_of "$core_to"))"
	fi

	# A schema change is the part of a deploy that does not come back by
	# checking the old commit out again, so it gets its own line rather than
	# being left to spot in the commit list. Read in core, where the file is,
	# across the core commits the two ends record. A diff that cannot run (the
	# old pin's objects are gone) warns too, because silence would claim no
	# schema change.
	if ! core_git diff --quiet "$core_from" "$core_to" -- "$MIGRATIONS_PATH" 2>/dev/null; then
		say ""
		warn "migrations.ts changes in this range. The schema moves forward and"
		warn "--rollback will NOT move it back."
	fi

	if [[ $DEPLOY_ENVIRONMENT == dev ]]; then
		say ""
		say "  dev: once verified, every table is emptied and re-seeded"
	fi
}

# ---------------------------------------------------------------- config ----

# Held in memory for the life of the run so the privileged read happens once
# instead of once per key. Never exported, never printed.
SECRETS_BLOB=''

# Reads one key without sourcing the file: a secrets file is not a script, and
# sourcing it would execute whatever a stray backtick happened to contain.
env_value() {
	blob_value "$1" "$SECRETS_BLOB"
}

blob_value() {
	local key=$1 blob=$2 line
	line=$(grep -E "^[[:space:]]*${key}=" <<<"$blob" | tail -1) || return 1
	line=${line#*=}
	line=${line%\"} line=${line#\"}
	line=${line%\'} line=${line#\'}
	printf '%s' "$line"
}

# A dev deployment's settings that are secrets nowhere (the tester password,
# the Mailpit mail settings, the admin login account) live in the site's
# repository, in deploy/dev.env beside its skin, so a change to them is a
# commit that redeploys dev. Loaded only where deploy.env declares dev:
# production checks out the same site repository, this file included, and
# never reads it. The file has to declare dev itself as well, so values
# committed there for production are refused rather than loaded.
#
# Layered under the secrets file, which wins on any key both set: compose takes
# the last --env-file, and the dev overlay (deploy/mailpit.compose.yml) lists
# the same two files in the same order as the containers' env_file. Prepended to
# SECRETS_BLOB for the same reason, so every check below reads what the app will.
layer_dev_settings() {
	COMPOSE=("${COMPOSE_BASE[@]}")
	[[ $DEPLOY_ENVIRONMENT == dev ]] || return 0
	local skin file text declared layered
	skin=$(compose_skin_dir) || die $E_CONFIG \
		"Could not resolve SKIN_DIR the way compose does." \
		"Run '${DOCKER[*]} compose config --quiet' to see why. Nothing was migrated or restarted."
	skin=${skin%.}
	file=$(skin_file "$skin")
	if [[ ! -f $file ]]; then
		say "  dev settings: none at $file"
		return 0
	fi
	text=$(<"$file")
	declared=$(file_declaration "$file") || die $E_CONFIG \
		"Could not read the LOREM_ENVIRONMENT $file declares the way compose does." \
		"Run '${DOCKER[*]} compose config --quiet' with it as an env_file to see why." \
		"Nothing was migrated or restarted."
	declared=${declared%.}
	[[ $declared == dev ]] || die $E_CONFIG \
		"$file sets LOREM_ENVIRONMENT=${declared:-<unset>}, not dev." \
		"A tracked settings file is loaded only when it declares dev, so a production" \
		"value committed to it never reaches a deployment. Nothing was migrated or restarted."
	COMPOSE=(--env-file "$file" "${COMPOSE_BASE[@]}")
	# The layer is itself an interpolation source, so a SKIN_DIR in it that no
	# other source sets would point the overlay's env_file at a file nobody validated.
	layered=$(compose_skin_dir) && [[ ${layered%.} == "$skin" ]] || die $E_CONFIG \
		"$file changes the SKIN_DIR compose resolves, so the overlay would load a" \
		"different settings file from the one checked here. Set SKIN_DIR in" \
		"deploy/deploy.env or the account .env, not in $file. Nothing was migrated or restarted."
	SECRETS_BLOB=$text$'\n'$SECRETS_BLOB
	say "  dev settings: $file"
}

# SKIN_DIR as compose interpolates it into the overlay's env_file, asked of
# compose itself over the same env files, environment and privilege as every
# other compose call here, because dotenv quoting, inline comments,
# interpolation and precedence are compose's to decide. Only SKIN_DIR leaves
# the query, followed by a '.' so trailing whitespace survives $(...); empty
# when no source sets it.
# shellcheck disable=SC2016
readonly SKIN_QUERY='services:
  skin-query:
    image: scratch
    environment:
      SKIN_DIR: "${SKIN_DIR:-}"
'
compose_skin_dir() {
	command -v python3 >/dev/null 2>&1 || return 1
	local json
	json=$(compose -f - config --format json <<<"$SKIN_QUERY" 2>/dev/null) || return 1
	python3 -I -c '
import json, sys, unicodedata
value = json.load(sys.stdin)["services"]["skin-query"].get("environment", {}).get("SKIN_DIR") or ""
if any(unicodedata.category(c) == "Cc" for c in value):
    sys.exit(3)
sys.stdout.write(value + ".")
' <<<"$json"
}

# The compose binary docker's own plugin lookup finds. Run directly rather than
# as `docker compose`, it starts with only the PWD the declaration check pins:
# through the CLI it would inherit whatever docker needs to reach its daemon
# (DOCKER_HOST, HOME, PATH) plus the variables the CLI hands every plugin (a
# per-call socket path, the CLI's own path), and compose interpolates an env
# file from all of them. Client-side only, so no daemon and no sudo.
compose_binary() {
	local path
	path=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}' 2>/dev/null) || true
	[[ $path == /* && -x $path ]] || return 1
	printf '%s' "$path"
}

# The LOREM_ENVIRONMENT a tracked settings file declares by itself: decoded with
# compose-go v2.17.0's dotenv rules (export, quoting, escapes, comments, the
# colon form, interpolation from earlier lines, the last assignment winning)
# with nothing in scope but the file's own assignments. Compose cannot be asked
# for that: every way of running it puts a PWD into the scope, from the working
# directory when the environment has none, and a service env_file adds the
# inferred project name, and either beats an assignment in the file. So the
# rules are ported, and compose checks the port on every call: decoding the
# file with PWD pinned empty and then nonempty, both must agree on every key,
# or the file is refused (exit 4) rather than judged by a reader that differs
# from the one the containers get. Only the declaration leaves python, followed
# by '.' so trailing whitespace survives $(...).
# shellcheck disable=SC2016
readonly DECLARATION_PY='import json, re, subprocess, sys, unicodedata

GO_SPACE = set('\''\t\n\v\f\r \x85\xa0     　'\'') | {chr(c) for c in range(0x2000, 0x200b)}
LINE_SPACE = set('\''\t\v\f\r \x85\xa0'\'')
EXPORT = re.compile(r'\''export[\t\n\f\r ]+'\'')
ESCAPE = re.compile(r'\''(\\(?:[abcfnrtv$"\\]|0[0-9]{0,3}))'\'')
NAME = '\''[_A-Za-z\u017f\u212a][_A-Za-z0-9\u017f\u212a]*'\''
TEMPLATE = re.compile(r'\''\$(?:(?P<escaped>\$)|(?P<named>'\'' + NAME + r'\'')|{(?:(?P<braced>'\'' + NAME + r'\''(?::?[-+?](.*))?)}|(?P<invalid>)))'\'')
OPERATORS = ('\'':?'\'', '\''?'\'', '\'':-'\'', '\''-'\'', '\'':+'\'', '\''+'\'')
SIMPLE = re.compile(r'\''[_A-Za-z][_A-Za-z0-9]*'\'')


class Refused(Exception):
    pass


def closing_brace(s):
    depth, i = 0, 0
    while i < len(s):
        if s[i] == '\''}'\'':
            depth -= 1
            if depth == 0:
                return i
        if s[i] == '\''{'\'':
            depth += 1
            i += 1
        i += 1
    return -1


def substitute(template, mapping):
    def replace(match):
        return replacement(match.group(0), mapping)
    return TEMPLATE.sub(replace, template)


def replacement(substring, mapping):
    found = [(substring.find(op), op) for op in OPERATORS if substring.find(op) >= 0]
    op = min(found)[1] if found else OPERATORS[0]
    close = closing_brace(substring)
    rest = '\'''\''
    if close > -1:
        rest, substring = substring[close + 1:], substring[:close + 1]
    groups = TEMPLATE.match(substring).groupdict()
    if groups['\''escaped'\'']:
        return groups['\''escaped'\'']
    name, braced = groups['\''named'\''] or '\'''\'', False
    if not name:
        name, braced = groups['\''braced'\''] or '\'''\'', True
    if not name:
        raise Refused('\''invalid template'\'')
    if braced and op in name:
        var, arg = name.split(op, 1)
        value, present = mapping(var)
        if op in ('\'':?'\'', '\''?'\''):
            if not present or (op == '\'':?'\'' and value == '\'''\''):
                substitute(arg, mapping)
                raise Refused('\''required variable is missing'\'')
        elif op in ('\'':-'\'', '\''-'\''):
            if not present or (op == '\'':-'\'' and value == '\'''\''):
                value = substitute(arg, mapping)
        elif present and (op == '\''+'\'' or value != '\'''\''):
            value = substitute(arg, mapping)
        return value + substitute(rest, mapping)
    return mapping(name)[0]


def unescape(match):
    text = match.group(0)
    if text == '\''\\$'\'':
        return '\''$$'\''
    if text.startswith('\''\\0'\''):
        digits = text[2:]
        if len(digits) == 3 and all(c in '\''01234567'\'' for c in digits) and int(digits, 8) < 256:
            return chr(int(digits, 8))
        return '\''\\'\'' + digits
    simple = {'\''a'\'': '\''\a'\'', '\''b'\'': '\''\b'\'', '\''f'\'': '\''\f'\'', '\''n'\'': '\''\n'\'', '\''r'\'': '\''\r'\'', '\''t'\'': '\''\t'\'', '\''v'\'': '\''\v'\'', '\''"'\'': '\''"'\'', '\''\\'\'': '\''\\'\''}
    return simple.get(text[1], text)


def is_key_char(c):
    return c in '\''_.-[]'\'' or unicodedata.category(c)[0] in '\''LN'\''


def decode(src, scope):
    out = {}

    def lookup(key):
        if key in scope:
            return scope[key], True
        return out.get(key, '\'''\''), key in out

    if src.startswith('\''﻿'\''):
        src = src[1:]
    while True:
        pos = next((i for i, c in enumerate(src) if c not in GO_SPACE), -1)
        if pos == -1:
            return out
        src = src[pos:]
        if src[0] == '\''#'\'':
            pos = src.find('\''\n'\'')
            if pos == -1:
                return out
            src = src[pos:]
            continue
        if EXPORT.match(src):
            src = src[len('\''export'\''):].lstrip('\'''\''.join(LINE_SPACE))
        key, offset, inherited = None, None, False
        for i, c in enumerate(src):
            if c in LINE_SPACE:
                continue
            if c in '\''=:\n'\'':
                key, offset, inherited = src[:i], i + 1, c == '\''\n'\''
                break
            if not is_key_char(c):
                raise Refused('\''unexpected character in a variable name'\'')
        if key is None:
            key, offset, inherited = src, len(src), True
        key = key.rstrip('\'''\''.join(GO_SPACE))
        src = src[offset:].lstrip('\'''\''.join(LINE_SPACE))
        if key == '\'''\'' or '\'' '\'' in key:
            raise Refused('\''invalid key'\'')
        if inherited:
            value, present = lookup(key)
            if present:
                out[key] = value
            continue
        if not src or src[0] not in '\''"\'\'''\'':
            value, _, src = src.partition('\''\n'\'')
            value = value.split('\'' #'\'', 1)[0].rstrip('\'''\''.join(GO_SPACE))
            out[key] = substitute(value, lookup)
            continue
        quote, chars, escaped, end = src[0], [], False, None
        for i in range(1, len(src)):
            c = src[i]
            if c != quote:
                if not escaped and c == '\''\\'\'':
                    escaped = True
                    continue
                if escaped:
                    escaped = False
                    chars.append('\''\\'\'')
                chars.append(c)
                continue
            if escaped:
                escaped = False
                chars.append(c)
                continue
            end = i
            break
        if end is None:
            raise Refused('\''unterminated quoted value'\'')
        value = '\'''\''.join(chars)
        if quote == '\''"'\'':
            value = substitute(ESCAPE.sub(unescape, value), lookup)
        out[key] = value
        src = src[end + 1:]


def compose_view(binary, path, pwd, keys):
    environment = {k: '\''${%s+=}${%s}'\'' % (k, k) for k in keys}
    query = json.dumps({'\''services'\'': {'\''declaration'\'': {'\''image'\'': '\''scratch'\'', '\''environment'\'': environment}}})
    result = subprocess.run([binary, '\''--env-file'\'', path, '\''-f'\'', '\''-'\'', '\''config'\'', '\''--format'\'', '\''json'\''],
                            input=query.encode(), env={'\''PWD'\'': pwd}, capture_output=True)
    if result.returncode != 0:
        return None
    got = json.loads(result.stdout)['\''services'\'']['\''declaration'\''].get('\''environment'\'') or {}
    return {k: (v or '\'''\'').replace('\''$$'\'', '\''$'\'') for k, v in got.items()}


def main(binary, path):
    try:
        with open(path, '\''rb'\'') as f:
            src = f.read().decode('\''utf-8'\'')
    except (OSError, UnicodeDecodeError):
        return 1
    try:
        declared = decode(src, {}).get('\''LOREM_ENVIRONMENT'\'', '\'''\'')
    except Refused:
        return 1
    for pwd in ('\'''\'', '\''/lorem-declaration'\''):
        scope = {'\''PWD'\'': pwd}
        try:
            mine = {**decode(src, scope), **scope}
        except Refused:
            mine = None
        keys = sorted({k for k in (mine or {}) if SIMPLE.fullmatch(k)} | {'\''LOREM_ENVIRONMENT'\''})
        theirs = compose_view(binary, path, pwd, keys)
        if mine is None or theirs is None:
            if (mine is None) != (theirs is None):
                return 4
            continue
        if {k: '\''='\'' + mine[k] if k in mine else '\'''\'' for k in keys} != {k: theirs.get(k, '\'''\'') for k in keys}:
            return 4
    if any(unicodedata.category(c) == '\''Cc'\'' for c in declared):
        return 3
    sys.stdout.write(declared + '\''.'\'')
    return 0


sys.exit(main(sys.argv[1], sys.argv[2]))'
file_declaration() {
	local binary
	binary=$(compose_binary) || return 1
	python3 -I -c "$DECLARATION_PY" "$binary" "$1" 2>/dev/null
}

# Where compose finds a path relative to the project directory, which is core's.
skin_file() {
	local skin=${1:-skin/default}
	[[ $skin == /* ]] || skin=$CORE_ROOT/$skin
	printf '%s' "$skin/deploy/dev.env"
}

# The environment compose hands each service, after its dotenv syntax,
# interpolation, env_file order and environment: block have all resolved: the
# answer the containers get, so a check reading it cannot pass a value the app
# never sees, or miss one spelled differently in a file. One line per service
# (`S<tab>name`) and one per checked key (`E<tab>service<tab>key<tab>value`).
# Only the keys in EFFECTIVE_KEYS leave python, and SITE_GATE_PASSWORD only as
# `set`: compose's output carries every secret, and none of it is printed or
# held in this shell. A checked value holding a control character is refused
# rather than encoded: a tab or newline in it would shift or split its record,
# and every check below would then read a field that is not the value the
# container gets (the SMTP client trims a leading tab and connects anyway).
EFFECTIVE_ENV=''
readonly EFFECTIVE_KEYS=(LOREM_ENVIRONMENT ORIGIN PUBLIC_BASE_DOMAIN SITE_GATE MAIL_TRANSPORT SMTP_HOST)
# shellcheck disable=SC2016
readonly EFFECTIVE_PY='
import json, sys, unicodedata
keys = sys.argv[1:]
lines = []
for name, service in (json.load(sys.stdin).get("services") or {}).items():
    if any(unicodedata.category(c) == "Cc" for c in name):
        print("a service name holds a control character")
        sys.exit(3)
    lines.append("S\t" + name)
    env = service.get("environment") or {}
    for key in keys:
        if env.get(key) is None:
            continue
        value = str(env[key])
        if any(unicodedata.category(c) == "Cc" for c in value):
            print("%s in service %s holds a control character" % (key, name))
            sys.exit(3)
        lines.append("E\t%s\t%s\t%s" % (name, key, value))
    if env.get("SITE_GATE_PASSWORD"):
        lines.append("E\t%s\tSITE_GATE_PASSWORD\tset" % name)
print("\n".join(lines))
'

resolve_effective_env() {
	command -v python3 >/dev/null 2>&1 || die $E_PRECONDITION \
		"python3 is not on PATH." \
		"deploy.sh reads the configuration compose resolves for the containers" \
		"with it. Install python3 (Ubuntu's python3-minimal is enough)."
	local json
	# --profile migrate, so the runner that migrates and resets is checked too.
	json=$(compose --profile migrate config --format json 2>/dev/null) || return 1
	local rc=0 out
	out=$(python3 -I -c "$EFFECTIVE_PY" "${EFFECTIVE_KEYS[@]}" <<<"$json") || rc=$?
	((rc != 3)) || die $E_CONFIG \
		"The configuration compose resolved is refused: $out." \
		"A tab, newline or other control character in it reaches the container but" \
		"not this check intact. Remove it from deploy/deploy.env, the account .env" \
		"or the tracked dev settings. Nothing was migrated or restarted."
	((rc == 0)) || die $E_CONFIG \
		"Could not read the configuration compose resolved." \
		"Run '${DOCKER[*]} compose config --quiet' to check it."
	EFFECTIVE_ENV=$out
}

# One key as compose resolves it for one service; non-zero when unset there.
service_value() {
	awk -F'\t' -v s="$1" -v k="$2" '
		$1 == "E" && $2 == s && $3 == k { v = substr($0, length(s) + length(k) + 5); found = 1 }
		END { if (!found) exit 1; printf "%s", v }' <<<"$EFFECTIVE_ENV"
}

app_value() { service_value "$APP_SERVICE" "$1"; }

# On dev the tracked settings reach the containers through the Mailpit overlay's
# env_file, not through deploy.sh. A dev host whose COMPOSE_FILE leaves the
# overlay out would pass every check above on values its app never receives.
require_dev_layer() {
	[[ $DEPLOY_ENVIRONMENT == dev && ${#COMPOSE[@]} -gt ${#COMPOSE_BASE[@]} ]] || return 0
	local service
	for service in "$APP_SERVICE" migrate; do
		[[ $(service_value "$service" LOREM_ENVIRONMENT || true) == dev ]] || die $E_CONFIG \
			"The tracked dev settings do not reach the $service container." \
			"Compose resolves no LOREM_ENVIRONMENT=dev for it, so the app and the reset" \
			"would run without the settings this deploy checked. Set" \
			"COMPOSE_FILE=docker-compose.yml:deploy/mailpit.compose.yml in deploy/deploy.env."
	done
}

# Mailpit exists only in the dev overlay. Production's mail naming it, or
# production loading that overlay, is a deployment whose sign-in links land in
# a container nobody reads (or one that does not exist), and a successful
# deploy would hide it until the first member could not sign in. Decided on
# what compose resolves, so no spelling of the host or the file list gets past.
refuse_dev_mail() {
	[[ $DEPLOY_ENVIRONMENT == dev ]] && return 0
	local hits
	hits=$(awk -F'\t' '$1 == "S" && tolower($2) ~ /mailpit/' <<<"$EFFECTIVE_ENV")
	[[ -z $hits ]] || refuse_mail_overlay
	hits=$(awk -F'\t' '$1 == "E" && $3 == "SMTP_HOST" && tolower($4) ~ /mailpit/ { print $2 }' <<<"$EFFECTIVE_ENV")
	[[ -z $hits ]] || die $E_CONFIG \
		"SMTP_HOST resolves to the dev capture inbox for: $(tr '\n' ' ' <<<"$hits")on a deployment that is not dev." \
		"deploy/deploy.env does not set LOREM_ENVIRONMENT=dev, so this is a real" \
		"deployment and its sign-in mail would never reach a member. Point SMTP_HOST" \
		"at the real relay."
}

# The overlay named outright, checked ahead of compose, whose own check of the
# overlay's required password would otherwise answer first and less usefully.
# refuse_dev_mail decides on the services compose resolves, whatever the spelling.
refuse_named_overlay() {
	[[ $DEPLOY_ENVIRONMENT == dev ]] && return 0
	local files
	files="$(env_value COMPOSE_FILE || true):${COMPOSE_FILE:-}"
	[[ ${files,,} != *mailpit* ]] || refuse_mail_overlay
}

refuse_mail_overlay() {
	die $E_CONFIG \
		"COMPOSE_FILE loads deploy/mailpit.compose.yml on a deployment that is not dev." \
		"That overlay starts the capture inbox and loads the site's tracked dev settings." \
		"Remove it from COMPOSE_FILE, or set LOREM_ENVIRONMENT=dev if this host is dev."
}

# The account's half of the configuration, which no checkout changes: a deploy
# refuses on these whichever tree is on disk.
check_secrets_readable() {
	"${PRIV[@]}" test -r "$PG_SECRETS_FILE" || die $E_CONFIG \
		"Cannot read $PG_SECRETS_FILE." \
		"The postgres service loads it via env_file, so the database would come" \
		"up with no credentials the app could match."

	SECRETS_BLOB=$("${PRIV[@]}" cat "$SECRETS_FILE" 2>/dev/null) || die $E_CONFIG \
		"Cannot read $SECRETS_FILE." \
		"compose loads it via env_file, so the container would start without" \
		"any of its configuration. Check the path and the file's ownership."
}

# The app throws on a bad SITE_GATE and refuses to boot, so checking the same
# combinations here turns a restart-loop into a message, while the running
# container is still untouched. Values are never printed — only their presence
# and their allowed spellings.
check_config() {
	step "Checking $SECRETS_FILE"
	check_secrets_readable

	layer_dev_settings
	refuse_named_overlay
	# A dev deploy can fetch the tracked settings the overlay needs to resolve at
	# all. Before the fast-forward that is no verdict; the check after it, which
	# runs before the migration, is.
	if ! resolve_effective_env; then
		if ! [[ $DEPLOY_ENVIRONMENT == dev ]] || ((CHECKED_OUT || DRY_RUN)) ||
			((${#COMPOSE[@]} > ${#COMPOSE_BASE[@]})); then
			die $E_CONFIG \
				"docker-compose.yml does not validate with this deployment's settings." \
				"Run '${DOCKER[*]} compose config --quiet' to see why; without --quiet it" \
				"prints every secret."
		fi
		say "  dev settings: not in this checkout yet, checked after the fast-forward"
		return 0
	fi
	refuse_dev_mail
	require_dev_layer
	[[ $DOCKER_MODE != rootless ]] || check_project

	local pg_missing=()
	local key
	for key in POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB; do
		"${PRIV[@]}" grep -qE "^[[:space:]]*${key}=" "$PG_SECRETS_FILE" 2>/dev/null ||
			pg_missing+=("$key")
	done
	((${#pg_missing[@]} == 0)) || die $E_CONFIG \
		"$PG_SECRETS_FILE is missing: ${pg_missing[*]}." \
		"The database and the app read these from separate files, so a gap here" \
		"starts a database the app cannot authenticate against."

	local mode
	mode=$("${PRIV[@]}" stat -c '%a' "$SECRETS_FILE" 2>/dev/null ||
		"${PRIV[@]}" stat -f '%Lp' "$SECRETS_FILE" 2>/dev/null || echo '')
	if [[ -n $mode && ${mode: -2} != "00" ]]; then
		warn "$SECRETS_FILE is mode $mode on a shared host. 600 is the intent."
	fi

	local missing=()
	for key in ORIGIN PUBLIC_BASE_DOMAIN; do
		[[ -n $(app_value "$key" || true) ]] || missing+=("$key")
	done
	((${#missing[@]} == 0)) || die $E_CONFIG \
		"Required key(s) absent or empty: ${missing[*]}" \
		"ORIGIN missing makes every form action fail with a cross-site error" \
		"while pages keep loading, which is a confusing way to find out."

	local gate
	gate=$(app_value SITE_GATE || true)
	gate=${gate,,}
	case "${gate:-off}" in
		off) GATE_ON=0 ;;
		password)
			GATE_ON=1
			[[ -n $(app_value SITE_GATE_PASSWORD || true) ]] || die $E_CONFIG \
				"SITE_GATE=password but SITE_GATE_PASSWORD is empty or absent." \
				"The app refuses to start on this, so the container would restart-loop."
			;;
		*)
			die $E_CONFIG \
				"SITE_GATE is '${gate}', which is neither 'off' nor 'password'." \
				"The app throws on any other value and will not start."
			;;
	esac

	# The remaining enum the app throws on. A typo is a container that will not
	# boot, so checking it here costs one grep and turns a restart loop into a
	# message.
	local mail
	mail=$(app_value MAIL_TRANSPORT || true)
	mail=${mail,,}
	case "${mail:-smtp}" in
		smtp | mailgun) ;;
		*)
			die $E_CONFIG \
				"MAIL_TRANSPORT is '${mail}', which is neither 'smtp' nor 'mailgun'." \
				"The app throws on any other value and will not start."
			;;
	esac

	local gate_state=off
	((GATE_ON)) && gate_state=on
	say "  gate: ${gate_state}"

	# Core's neutral skin is the compose default, which is right for core on its
	# own and never right for a site that pins it: the build succeeds, boots and
	# serves another community's name. Read from the two files compose reads,
	# because sudo drops anything exported.
	if [[ $LAYOUT == pinned && -z $(env_value SKIN_DIR || true) ]] &&
		! grep -qE '^[[:space:]]*SKIN_DIR=.' "$LOREM_DEPLOY_ROOT/deploy/deploy.env" 2>/dev/null; then
		die $E_CONFIG \
			"SKIN_DIR is not set, so the image would build core's default skin." \
			"Set it in $SECRETS_FILE to the site's skin, relative to $CORE_ROOT" \
			"(.. when the skin sits at the root of the site's repository)."
	fi

	compose config --quiet 2>/dev/null || die $E_CONFIG \
		"docker-compose.yml does not validate." \
		"Run '${DOCKER[*]} compose config' to see why."
}

# Installing the backup units is a manual step (docs/operations.md,
# "Install"), so a host this script deployed can have a running site and no
# backups. A warning rather than a refusal: a deploy is not the moment to block
# on it, but it is the one command every operator runs, so its last word should
# not let anyone believe postgres-data is protected when nothing is dumping it.
check_backup_timer() {
	if ! command -v systemctl >/dev/null 2>&1; then
		warn "No systemctl here, so nothing can say whether a backup timer is installed."
		warn "  Without one postgres-data is never backed up. docs/operations.md, \"Backups\"."
		return 0
	fi
	# Each site copies the example unit pair under its own name, so the name
	# proves nothing: a shared host can run another application's backup timer.
	# A timer counts only when the service it triggers starts this checkout's
	# backup.sh. Read with bash builtins alone, because systemctl is the only
	# command the check can count on finding.
	local want="${CORE_ROOT:-}/deploy/backup.sh" units unit _ svc others=() scope
	# In the rootless layout the timer is the account's own user unit, which
	# the system manager does not list.
	local scopes=(system)
	[[ ${DOCKER_MODE:-rootless} == rootless ]] && scopes+=(user)
	for scope in "${scopes[@]}"; do
		local sc=(systemctl)
		[[ $scope == user ]] && sc+=(--user)
		units=$("${sc[@]}" list-unit-files --type=timer --no-legend '*-backup.timer' 2>/dev/null) || units=''
		while read -r unit _; do
			[[ -n $unit ]] || continue
			"${sc[@]}" is-enabled --quiet "$unit" 2>/dev/null || continue
			"${sc[@]}" is-active --quiet "$unit" 2>/dev/null || continue
			for svc in $("${sc[@]}" show -p Triggers --value "$unit" 2>/dev/null); do
				if [[ -n ${CORE_ROOT:-} && $("${sc[@]}" show -p ExecStart --value "$svc" 2>/dev/null) == *"path=$want ;"* ]]; then
					say "  backups: $unit ($scope) runs $want"
					return 0
				fi
			done
			others+=("$unit")
		done <<<"$units"
	done
	if [[ -n ${others[*]:-} ]]; then
		warn "Backup coverage for this deployment cannot be confirmed. Enabled: ${others[*]},"
		warn "  but no enabled timer starts $want."
		warn "  Point a timer's service at it with step 5 of docs/operations.md, \"Install\"."
		return 0
	fi
	warn "No backup timer for this checkout is installed and running: postgres-data is NOT being backed up."
	warn "  Install one with step 5 of docs/operations.md, \"Install\"."
}

# ---------------------------------------------------------------- deploy ----

checkout_target() {
	if [[ $(git rev-parse HEAD) != "$TARGET" ]]; then
		step "Updating work tree"
		mkdir -p "$STATE_DIR"
		# The landed record is kept before the intent replaces it, so a stop
		# before the parent moves leaves the drift it owns explained.
		local landed
		if landed=$(landed_record); then
			printf '%s\n' "$landed" >"$ACCEPTED_FILE.tmp"
			mv -f "$ACCEPTED_FILE.tmp" "$ACCEPTED_FILE"
		else
			rm -f "$ACCEPTED_FILE"
		fi
		printf '%s %s %s %s\n' "$TARGET" "$(core_git rev-parse HEAD)" "$PREDECESSOR" "$(git rev-parse HEAD)" \
			>"$TRANSITION_FILE.tmp"
		mv -f "$TRANSITION_FILE.tmp" "$TRANSITION_FILE"
		if ((ROLLBACK)); then
			git checkout --quiet --detach "$TARGET"
		else
			# --ff-only: a deploy host must never resolve a merge.
			git merge --ff-only --quiet "$TARGET" || die $E_PRECONDITION \
				"Cannot fast-forward to $TARGET." \
				"The checkout has diverged from origin/main. Inspect it by hand;" \
				"a deploy is not the place to reconcile history."
		fi
		[[ $(git rev-parse HEAD) == "$TARGET" ]] || die $E_PRECONDITION \
			"The work tree is at $(git rev-parse --short HEAD), not $(git rev-parse --short "$TARGET")." \
			"Nothing was built or migrated. Inspect the checkout by hand."
		say "  now at $(git rev-parse --short HEAD)"
		record_prior "$PREDECESSOR"
	fi

	sync_core

	# This run is still executing the version parsed before the fast-forward, so
	# any change to the script itself takes effect on the next one. Said here
	# rather than left to be deduced from a failure that looks like the fix did
	# not work. Compared in core against CORE_START, because that commit is what
	# this process is executing; the parent's previous pin can already name the
	# new core when an earlier run stopped between moving the parent and core.
	if ! core_git diff --quiet "$CORE_START" "$(core_git rev-parse HEAD)" -- "$SELF_PATH" 2>/dev/null; then
		warn "$SELF_SHOWN changed in this range. This run is the previous version;" \
			"re-run the deploy afterwards to pick the new one up."
		SELF_CHANGED=1
	fi

	CORE_TAG=$(core_tag_of "$(core_git rev-parse HEAD)")
}

# Written the moment the work tree moves rather than when the deploy succeeds: a
# run that fails after the move has still replaced the predecessor, and
# --rollback is the advice every later failure prints. A run that moves nothing
# (the CI wrapper's second pass, a retry after a failure) never reaches here, so
# it cannot overwrite the release it would roll back to with the one now running.
record_prior() {
	mkdir -p "$STATE_DIR"
	printf '%s\n' "$1" >"$PRIOR_FILE.tmp"
	mv -f "$PRIOR_FILE.tmp" "$PRIOR_FILE"
}

# Run once a deploy is committed to changing things, before anything moves. An
# unfinished move's predecessor goes to prior-commit first, because a retry at
# the same target moves nothing and so would never write it. Then the
# predecessor for this run: HEAD, unless an unfinished move put HEAD there and
# it was never built, in which case the site still runs what that move
# recorded. A rollback steps back from HEAD either way, so a second --rollback
# returns to where the first started.
settle_transition() {
	local unfinished
	if unfinished=$(moved_transition predecessor) && [[ -n $unfinished ]]; then
		record_prior "$unfinished"
		((ROLLBACK)) || {
			PREDECESSOR=$unfinished
			return 0
		}
	fi
	PREDECESSOR=$(git rev-parse HEAD)
}

# A target whose configuration is refused never runs, so it must not stay on
# disk either: the next run's pre-move check reads the checked-out tree, and
# --rollback and a repaired deploy both start there. The tree, core and the
# three records the move rewrites are captured before settle_transition touches
# any of them, and put back when the check after the move refuses. Any other
# stop in that window (an interrupt, a core that will not sync) keeps the move
# and its transition record, which retry and --rollback already finish. The
# check after the move refuses with exit 2 as well as 4: the project its
# compose resolves can disagree with the daemon's containers, and that target
# must not stay on disk either.
# Each record is held as presence plus contents, so one absent before stays
# absent.
snapshot_tree() {
	SNAP_HEAD=$(git rev-parse HEAD)
	SNAP_BRANCH=$(git symbolic-ref -q --short HEAD || true)
	SNAP_CORE=$(core_git rev-parse HEAD)
	SNAP_RECORDS=()
	local file
	for file in "$PRIOR_FILE" "$TRANSITION_FILE" "$ACCEPTED_FILE"; do
		if [[ -f $file ]]; then
			SNAP_RECORDS+=("$file" 1 "$(<"$file")")
		else
			SNAP_RECORDS+=("$file" 0 '')
		fi
	done
}

restore_snapshot() {
	local rc=$?
	trap - EXIT
	((rc == E_CONFIG || (CHECKED_OUT && rc == E_PRECONDITION))) || return 0
	step "Restoring ${SNAP_HEAD:0:7}"
	local restored=1
	if [[ -n $SNAP_BRANCH ]]; then
		# --keep, not --hard: anything that is not this run's own move survives,
		# and a conflict stops the restore instead of discarding it.
		git checkout --quiet "$SNAP_BRANCH" && git reset --quiet --keep "$SNAP_HEAD" || restored=0
	else
		git checkout --quiet --detach "$SNAP_HEAD" || restored=0
	fi
	# Standalone: core is this repository, so the line above already moved it.
	if [[ $LAYOUT == pinned ]]; then
		core_git checkout --quiet --detach "$SNAP_CORE" || restored=0
	fi
	local i
	for ((i = 0; i < ${#SNAP_RECORDS[@]}; i += 3)); do
		if [[ ${SNAP_RECORDS[i + 1]} == 1 ]]; then
			printf '%s\n' "${SNAP_RECORDS[i + 2]}" >"${SNAP_RECORDS[i]}.tmp" &&
				mv -f "${SNAP_RECORDS[i]}.tmp" "${SNAP_RECORDS[i]}" || restored=0
		else
			rm -f "${SNAP_RECORDS[i]}" || restored=0
		fi
	done
	if ((restored)) && [[ $(git rev-parse HEAD) == "$SNAP_HEAD" && $(core_git rev-parse HEAD) == "$SNAP_CORE" ]]; then
		say "  work tree back at ${SNAP_HEAD:0:7}; nothing was migrated or restarted"
	else
		warn "Could not put the work tree back at ${SNAP_HEAD:0:7}. Nothing was migrated or" \
			"restarted. Run '$SELF_SHOWN --rollback', or deploy a corrected commit."
	fi
	exit "$rc"
}

# The parent moving does not move core: git leaves a submodule where it was
# until told otherwise. Then the result is checked rather than trusted, because
# an `update = none` in the config, or a checkout somebody moved by hand, makes
# the update succeed without changing anything, and the build would then carry
# a core the site's commit never named.
sync_core() {
	[[ $LAYOUT == pinned ]] || {
		clear_transition
		return 0
	}
	git submodule --quiet update --init -- "$CORE_PATH" || die $E_FETCH \
		"git submodule update failed for $CORE_PATH." \
		"Nothing was built. Check this host can read core's origin."
	local want have
	want=$(core_at HEAD)
	have=$(core_git rev-parse HEAD)
	[[ $have == "$want" ]] || die $E_PRECONDITION \
		"$CORE_PATH is at ${have:0:12}, but $(git rev-parse --short HEAD) records ${want:0:12}." \
		"Nothing was built or migrated. Check 'git submodule status' and" \
		"'git config --get submodule.$CORE_PATH.update', then re-run, or run" \
		"--rollback to return both to the release before this one."
	clear_transition
	say "  core at ${want:0:7} ($(core_tag_of "$want"))"
}

run_migrations() {
	((DO_MIGRATE)) || {
		warn "Skipping migrations (--no-migrate)."
		return 0
	}
	step "Migrating"
	# Postgres publishes no port, so the runner has to sit on the compose
	# network; that is what the migrate profile exists for. Non-zero here stops
	# the deploy before the app is replaced.
	#
	# --build is what keeps this honest. `run` reuses whatever image exists, and
	# the `up --build` below rebuilds only the app, so the migrate image can sit
	# at an older commit indefinitely. It then applies the migrations it knows
	# about, reports success, and the app's ensureSchema backstop quietly applies
	# the rest at boot — until the ledger runs ahead of the stale image and its
	# own consistency check fails the deploy. Rebuilding here means the step that
	# gates the deploy is running the code being deployed.
	compose --profile migrate run --build --rm migrate || die $E_MIGRATE \
		"Migration failed. The running container has NOT been replaced." \
		"The site is still serving the older version. Fix the migration" \
		"and run this again; nothing needs undoing." \
		"If the runner named LOREM_WRITERS_STOPPED above, nothing is broken:" \
		"that migration needs the app stopped. See docs/deployment.md, Migrations."
	MIGRATED=1
}

start_stack() {
	step "Building"
	# On the command line rather than exported into the environment. The daemon
	# call goes through sudo, and sudo's env_reset drops the variable before
	# compose reads it, so the image gets built with the `unknown` default while
	# every step still reports success. A host whose sudoers keeps more of the
	# environment would have hidden that; an argument cannot be dropped.
	#
	# TARGET is the commit checkout_target just moved to, so the image names the
	# code inside it rather than whatever was current when somebody typed a tag.
	# Pinned, that is the site's commit, and CORE_TAG says which core release
	# came with it.
	compose build --build-arg "LOREM_BUILD_SHA=$TARGET" --build-arg "CORE_TAG=$CORE_TAG" || die $E_START \
		"Build failed." \
		"Nothing was restarted, so the running site is still serving the old" \
		"container. Check '${DOCKER[*]} compose build' for the failing stage."

	# Separate from the build for the reason every other step here is ordered the
	# way it is: a build that fails must not have touched the running site.
	step "Starting"
	compose up -d || die $E_START \
		"Start failed." \
		"The old container may already be gone. Check '${DOCKER[*]} compose ps'" \
		"and '${DOCKER[*]} compose logs --tail 50 ${APP_SERVICE}', then consider --rollback."
}

wait_healthy() {
	step "Waiting for health"
	local waited=0
	until curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" 2>/dev/null; do
		((waited += 3))
		if ((waited >= HEALTH_TIMEOUT)); then
			compose logs --tail 40 "$APP_SERVICE" >&2 || true
			die $E_VERIFY \
				"No healthy response from $HEALTH_URL after ${HEALTH_TIMEOUT}s." \
				"The last 40 log lines are above. --rollback returns the code," \
				"but not the schema."
		fi
		sleep 3
	done
	say "  healthy after ${waited}s"
}

# A gate that failed open is the failure worth spending a request on: the whole
# reason to turn it on is that strangers do not see the site, and nothing else
# in this script would notice.
verify_gate() {
	((DO_VERIFY)) || {
		warn "Skipping verification (--no-verify)."
		return 0
	}
	step "Verifying"

	# Read from the container rather than from the page: the answer has to hold
	# whether or not the gate is up, and the running process is the authority on
	# which code it is running. A stale image passes every other check here — it
	# is healthy, it serves the right gate state, and it is the previous release.
	local running running_tag
	running=$(compose exec -T "$APP_SERVICE" printenv LOREM_BUILD_SHA 2>/dev/null | tr -d '\r\n' || true)
	running_tag=$(compose exec -T "$APP_SERVICE" printenv CORE_TAG 2>/dev/null | tr -d '\r\n' || true)
	# Both checked, and both reported: an unreadable stamp is a container nothing
	# can vouch for, not one to wave through. An empty CORE_TAG is the expected
	# value for an untagged standalone checkout, so only a difference fails.
	local wrong=()
	if [[ -z $running ]]; then
		wrong+=("The running container reports no LOREM_BUILD_SHA; expected ${TARGET:0:7}.")
	elif [[ $running != "$TARGET" ]]; then
		wrong+=("The running container was built from ${running:0:7}, not ${TARGET:0:7}.")
	fi
	[[ $running_tag == "$CORE_TAG" ]] ||
		wrong+=("The running container reports core '${running_tag}', not '${CORE_TAG}'.")
	((${#wrong[@]} == 0)) || die $E_VERIFY "${wrong[@]}" \
		"The build was served from cache, the restart did not take, or the image" \
		"was built without this deploy's stamps. Re-run, and if it repeats check" \
		"'${DOCKER[*]} compose images ${APP_SERVICE}'."
	say "  running ${TARGET:0:7}${CORE_TAG:+, core $CORE_TAG}"

	local body
	body=$(curl -fsS --max-time 10 "$SITE_URL" 2>/dev/null) || die $E_VERIFY \
		"$SITE_URL did not return a successful response." \
		"Check '${DOCKER[*]} compose logs --tail 50 ${APP_SERVICE}'."

	if ((GATE_ON)); then
		[[ $body == *'name="gate-password"'* ]] || die $E_VERIFY \
			"SITE_GATE=password, but the site served a page instead of the gate." \
			"The site is publicly readable right now. Check that the container" \
			"picked up the secrets file: '${DOCKER[*]} compose config | grep -i site_gate'."
		say "  gate is up: / serves the password form"
	else
		[[ $body != *'name="gate-password"'* ]] || die $E_VERIFY \
			"SITE_GATE is off, but the site is serving the gate." \
			"Members are locked out. Check the secrets file and restart."
		say "  gate is off: / serves the site"
	fi

	curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" || die $E_VERIFY \
		"/healthz stopped answering after the gate check."
	say "  /healthz answers"
	VERIFIED=1
}

# Dev holds seeded personas, never real data, and every deploy puts them back.
# After verification rather than before: the migrations ran against what the
# previous build left, which is the path production's data takes, and a build
# that fails to migrate or verify leaves dev's data where it was for whoever is
# debugging it.
reset_dev_data() {
	[[ $DEPLOY_ENVIRONMENT == dev ]] || return 0
	((MIGRATED && VERIFIED)) || die $E_RESET \
		"The dev data reset needs this deploy's migration and verification to have run" \
		"and passed (migrated=$MIGRATED, verified=$VERIFIED). Dev's data was left alone."
	step "Resetting dev data"
	compose --profile migrate run --rm -e LOREM_ENVIRONMENT=dev migrate \
		pnpm exec tsx scripts/seed.ts --reset || die $E_RESET \
		"The dev data reset failed. The new build is deployed and serving." \
		"Dev's data is whatever the reset left. Retry with 'deploy/run.sh seed --reset'."
	say "  data reset to the seed"
}

# ------------------------------------------------------------------ main ----

if ((CHECK_ISOLATION)); then
	audit_isolation
	exit 0
fi

preflight
((ROLLBACK)) || fetch_origin
resolve_target
check_core_pin
show_plan
# Checked before anything moves only where that tree is the one that will run.
# A different target is checked after the fast-forward, so a tree left refused
# on disk cannot stop --rollback or a corrected commit from replacing it.
check_secrets_readable
if [[ $(git rev-parse HEAD) == "$TARGET" ]]; then
	check_config
else
	set +e
	(
		set -e
		check_config
	)
	pre_move=$?
	set -e
	((pre_move == 0)) || warn "The checked-out tree's configuration is refused (above). It is not the" \
		"target: $(git rev-parse --short "$TARGET") is checked after the fast-forward, before anything migrates."
fi

if ((DRY_RUN)); then
	step "Dry run"
	check_backup_timer
	say "  Nothing was changed. Drop --dry-run to deploy."
	exit 0
fi

if ! confirm "Deploy $(git rev-parse --short "$TARGET")?"; then
	say "Aborted. Nothing was changed."
	exit 0
fi

snapshot_tree
trap restore_snapshot EXIT
settle_transition
checkout_target
CHECKED_OUT=1
# A configuration verdict holds only for the tree it read. Tracked files the
# resolution passes through (a COMPOSE_FILE override, dev's settings, core's
# compose) move with the checkout, so the tree that migrates and starts is
# checked here on every deployment.
check_config
trap - EXIT
run_migrations
start_stack
wait_healthy
verify_gate
reset_dev_data

step "Deployed"
say "  $(git rev-parse --short HEAD)${CORE_TAG:+, core $CORE_TAG}"
check_backup_timer
((SELF_CHANGED)) && say "  ${C_YELLOW}re-run $SELF_SHOWN: it updated itself this run${C_OFF}"
say "  ${C_DIM}roll the code back with: $SELF_SHOWN --rollback${C_OFF}"
