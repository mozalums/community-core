#!/usr/bin/env bash
#
# Run one of this project's operational scripts on the deploy host.
#
# The scripts are `tsx`, and a deploy host need not carry Node or pnpm: the same
# reason migrations run through a compose profile. Everything they need is
# already in the `migrate` service: the build stage of the image, `scripts/`
# mounted read-only, the secrets file, and a place on the compose network where
# the name `postgres` resolves. This runs them there.
#
#   deploy/run.sh export-members example > roster.csv
#   deploy/run.sh import-members example - < roster.csv
#   deploy/run.sh prune-audit
#   deploy/run.sh seed --reset        dev only: empty the database, re-seed personas
#
# Rebuilds the image first, for the reason deploy.sh does: `compose run` reuses
# whatever image exists, so without it a script silently runs against whatever
# commit the image was last built from. A configuration change applied by stale
# code is worse than one that fails.

set -euo pipefail

readonly SCRIPTS_DIR='scripts'
REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"

die() {
	printf 'error: %s\n' "$1" >&2
	shift
	for line in "$@"; do printf '       %s\n' "$line" >&2; done
	exit 1
}

available() {
	# The scripts a person would run, as opposed to the helpers they import.
	# db.ts is a connection factory and the check-*.ts pair runs in `pnpm check`.
	find "$SCRIPTS_DIR" -maxdepth 1 -name '*.ts' ! -name 'db.ts' ! -name 'check-*.ts' \
		-exec basename {} .ts \; | sort
}

usage() {
	cat <<EOF
Run a project script on the deploy host, inside the compose network.

Usage: deploy/run.sh <script> [args...]

Scripts:
$(available | sed 's/^/  /')

Examples:
  deploy/run.sh export-members example > roster.csv
  deploy/run.sh import-members example - < roster.csv
  deploy/run.sh prune-audit
  deploy/run.sh seed --reset    (dev only: LOREM_ENVIRONMENT=dev in deploy/deploy.env)
EOF
}

[[ $# -ge 1 ]] || {
	usage
	exit 1
}
case "$1" in
	-h | --help)
		usage
		exit 0
		;;
esac

script=$1
shift
[[ -f "$SCRIPTS_DIR/$script.ts" ]] || die "No such script: $script" \
	"Run 'deploy/run.sh --help' for the list."

# What this deployment is, read the way deploy.sh reads it: from deploy.env
# alone, in a subshell that starts with the variable unset, so a value exported
# in somebody's shell on the production host cannot stand in for the
# deployment's own declaration. Everything here is decided before docker is
# touched.
declared=$(
	unset LOREM_ENVIRONMENT
	# shellcheck disable=SC1091
	[[ -f deploy/deploy.env ]] && . deploy/deploy.env >/dev/null 2>&1
	printf '%s' "${LOREM_ENVIRONMENT:-}"
)

# `seed --reset` empties every table.
RUN_ENV=()
if [[ $script == seed ]]; then
	for arg in "$@"; do
		[[ $arg == --reset ]] || continue
		[[ $declared == dev ]] || die "seed --reset deletes this deployment's members, and runs only on dev." \
			"deploy/deploy.env sets LOREM_ENVIRONMENT=${declared:-<unset>}; a dev deployment sets LOREM_ENVIRONMENT=dev." \
			"Nothing was changed."
		RUN_ENV=(-e LOREM_ENVIRONMENT=dev)
	done
fi

# Same split as deploy.sh: git and the checkout stay with the invoking user,
# and only the daemon call borrows sudo. Adding that user to the docker group
# would be root over every container on a shared host.
DOCKER=(docker)
if ! docker info >/dev/null 2>&1; then
	if sudo -n true 2>/dev/null || { [[ -t 0 ]] && sudo -v; }; then
		DOCKER=(sudo docker)
	else
		die "Cannot reach the docker daemon, with or without sudo."
	fi
fi

# Host facts, read the way deploy.sh reads them so both reach the same stack.
if [[ -f deploy/deploy.env ]]; then
	set -a
	# shellcheck disable=SC1091
	. deploy/deploy.env
	set +a
fi
# Files rather than the environment, because sudo's env_reset drops exported
# variables before compose substitutes them; a host that moved its project name
# would otherwise run against the default stack. Same order as deploy.sh.
COMPOSE=(--env-file "${LOREM_SECRETS_DIR:-/data/secrets/lorem-host}/.env")
[[ -f deploy/deploy.env ]] && COMPOSE+=(--env-file deploy/deploy.env)

# SKIN_DIR as compose interpolates it into the overlay's env_file, asked of
# compose over the same files and environment as the run below, as deploy.sh
# asks it. Followed by '.' so trailing whitespace survives $(...).
# shellcheck disable=SC2016
readonly SKIN_QUERY='services:
  skin-query:
    image: scratch
    environment:
      SKIN_DIR: "${SKIN_DIR:-}"
'
skin_dir() {
	local json
	json=$("${DOCKER[@]}" compose "${COMPOSE[@]}" -f - config --format json <<<"$SKIN_QUERY" 2>/dev/null) || return 1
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

# On dev, the site's tracked settings (deploy/dev.env beside the skin) under the
# secrets file, as deploy.sh layers them, and refused on the same terms: a file
# that does not itself declare dev is never loaded, and neither is one that
# moves the SKIN_DIR that selected it.
if [[ $declared == dev ]]; then
	skin=$(skin_dir) || die "Could not resolve SKIN_DIR the way compose does." \
		"Run 'docker compose config --quiet' to see why. Nothing was changed."
	skin=${skin%.}
	settings="${skin:-skin/default}/deploy/dev.env"
	if [[ -f $settings ]]; then
		in_file=$(file_declaration "$settings") || die "Could not read the LOREM_ENVIRONMENT $settings declares the way compose does." \
			"Run 'docker compose config --quiet' with it as an env_file to see why. Nothing was changed."
		in_file=${in_file%.}
		[[ $in_file == dev ]] || die "$settings sets LOREM_ENVIRONMENT=${in_file:-<unset>}, not dev." \
			"A tracked settings file is loaded only when it declares dev. Nothing was changed."
		COMPOSE=(--env-file "$settings" "${COMPOSE[@]}")
		layered=$(skin_dir) && [[ ${layered%.} == "$skin" ]] || die \
			"$settings changes the SKIN_DIR compose resolves, so the overlay would load another file." \
			"Set SKIN_DIR in deploy/deploy.env or the account .env. Nothing was changed."
	fi
fi

printf '==> %s %s\n' "$script" "$*" >&2
exec "${DOCKER[@]}" compose "${COMPOSE[@]}" \
	--profile migrate run --build --rm ${RUN_ENV[@]+"${RUN_ENV[@]}"} migrate \
	pnpm exec tsx "$SCRIPTS_DIR/$script.ts" "$@"
