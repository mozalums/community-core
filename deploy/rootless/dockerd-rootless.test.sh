#!/usr/bin/env bash
#
# Drives deploy/rootless/dockerd-rootless through both phases with rootlesskit,
# dockerd and rm stubbed on PATH. The stub rm is there for a reason: phase two
# deletes /run/docker, which outside rootlesskit's namespace is the host's own.

set -uo pipefail

HERE=$(cd -- "${BASH_SOURCE[0]%/*}" && pwd) || exit 1
readonly SUT="$HERE/dockerd-rootless"

pass=0 fail=0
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

if bash -n "$SUT"; then ok 'syntax: bash -n accepts the launcher'; else bad 'syntax: bash -n accepts the launcher'; fi

T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/run"

# Records its flags, then runs the command after them the way rootlesskit does,
# inside a namespace this stub does not create.
cat >"$T/bin/rootlesskit" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$T/rootlesskit.args"
while [[ \$1 == --* ]]; do shift; done
exec "\$@"
STUB
cat >"$T/bin/dockerd" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$T/dockerd.args"
printf '%s' "\${_LOREM_ROOTLESS_CHILD:-}" >"$T/dockerd.child"
STUB
cat >"$T/bin/rm" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$@" >"$T/rm.args"
STUB
chmod +x "$T/bin/"*

PATH="$T/bin:$PATH" XDG_RUNTIME_DIR="$T/run" bash "$SUT" --log-level=warn >"$T/out" 2>&1
rc=$?
kit=$(cat "$T/rootlesskit.args" 2>/dev/null)
if ((rc == 0)) && [[ $kit == *"--state-dir=$T/run/dockerd-rootless"* && $kit == *--copy-up=/run* &&
	$kit == *--port-driver=builtin* && $kit == *--net=slirp4netns* && $kit == *"$SUT"* ]]; then
	ok 'phase one: execs rootlesskit with the state dir under XDG_RUNTIME_DIR, re-running the launcher'
else
	bad 'phase one: execs rootlesskit with the state dir under XDG_RUNTIME_DIR, re-running the launcher' "rc=$rc" "$kit" "$(cat "$T/out")"
fi
if [[ $(cat "$T/rm.args" 2>/dev/null) == $'-f\n/run/docker\n/run/containerd\n/run/xtables.lock' &&
	$(cat "$T/dockerd.args" 2>/dev/null) == --log-level=warn && $(cat "$T/dockerd.child" 2>/dev/null) == 1 ]]; then
	ok "phase two: clears the host daemon's /run entries, then execs dockerd with the caller's arguments"
else
	bad "phase two: clears the host daemon's /run entries, then execs dockerd with the caller's arguments" \
		"rm: $(cat "$T/rm.args" 2>/dev/null)" "dockerd: $(cat "$T/dockerd.args" 2>/dev/null)"
fi

rm_real=$(command -v -p rm)
"$rm_real" -f "$T/rootlesskit.args" "$T/dockerd.args"
PATH="$T/bin:$PATH" _LOREM_ROOTLESS_CHILD=1 XDG_RUNTIME_DIR="$T/run" bash "$SUT" >"$T/out" 2>&1
if [[ ! -e $T/rootlesskit.args && -e $T/dockerd.args ]]; then
	ok 'phase two alone: inside the namespace the launcher does not nest a second rootlesskit'
else
	bad 'phase two alone: inside the namespace the launcher does not nest a second rootlesskit' "$(cat "$T/out")"
fi

"$rm_real" -f "$T/rootlesskit.args"
env -u XDG_RUNTIME_DIR PATH="$T/bin:$PATH" bash "$SUT" >"$T/out" 2>&1
rc=$?
if ((rc != 0)) && grep -q 'XDG_RUNTIME_DIR is unset' "$T/out" && [[ ! -e $T/rootlesskit.args ]]; then
	ok 'no runtime dir: refuses before starting anything, naming the variable'
else
	bad 'no runtime dir: refuses before starting anything, naming the variable' "rc=$rc" "$(cat "$T/out")"
fi

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
