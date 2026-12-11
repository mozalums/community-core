#!/usr/bin/env bash
#
# scripts/release.sh writes tags, branches and pull requests in this
# repository and every site's, so a wrong call is visible to everyone and a tag
# cannot be taken back. CI's `changes` job runs this before anything else.
#
# A stub `gh` first on PATH answers each `gh api` call from a fixture file,
# 404s anything it has no fixture for, and logs every call with its JSON body,
# so a test asserts on exactly what would have reached GitHub. Nothing here
# reaches the network.

set -uo pipefail
unset SITE_REPOS

RELEASE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/release.sh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0

mkdir -p "$T/bin"
cat >"$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
[[ ${1:-} == api ]] || { echo "stub gh: only 'gh api' is stubbed, got: $*" >&2; exit 64; }
shift
method=GET input='' path=''
while (($#)); do
	case $1 in
	--method) method=$2; shift 2 ;;
	--input) input=$2; shift 2 ;;
	-*) echo "stub gh: unexpected flag $1" >&2; exit 64 ;;
	*) path=$1; shift ;;
	esac
done
body=''
[[ $input == - ]] && body=$(jq -c .)
printf '%s %s%s\n' "$method" "$path" "${body:+ $body}" >>"$GH_CALLS"
f=$GH_FIXTURES/$(printf '%s %s' "$method" "$path" | tr -c 'A-Za-z0-9._-' '_')
if [[ ! -f $f.json ]]; then
	echo '{"message":"Not Found","status":"404"}'
	echo 'gh: Not Found (HTTP 404)' >&2
	exit 1
fi
cat "$f.json"
status=200
[[ -f $f.status ]] && status=$(<"$f.status")
if ((status >= 400)); then
	echo "gh: $(jq -r .message "$f.json") (HTTP $status)" >&2
	exit 1
fi
STUB
chmod +x "$T/bin/gh"

readonly R=core-owner/core
readonly TAG=v0.1.15
readonly MAIN=1111111111111111111111111111111111111111
readonly MAIN_TREE=2222222222222222222222222222222222222222
readonly SKIN_BLOB=3333333333333333333333333333333333333333
readonly MERGE=4444444444444444444444444444444444444444
readonly TAG_OBJ=5555555555555555555555555555555555555555
readonly OLD_PIN=6666666666666666666666666666666666666666

reset() {
	rm -rf "$T/fx" "$T/calls"
	mkdir -p "$T/fx"
	: >"$T/calls"
}

# fx METHOD PATH JSON [STATUS]
fx() {
	local f
	f=$T/fx/$(printf '%s %s' "$1" "$2" | tr -c 'A-Za-z0-9._-' '_')
	printf '%s\n' "$3" >"$f.json"
	[[ -z ${4:-} ]] || printf '%s\n' "$4" >"$f.status"
}

# run ARGS...: runs release.sh with the stub, leaving OUT (stdout and stderr)
# and RC. SITE_REPOS comes from the caller's environment and stays absent in
# the child when the caller never set it, so omission is tested as omission.
run() {
	local -a site=(-u SITE_REPOS)
	[[ -z ${SITE_REPOS+set} ]] || site=("SITE_REPOS=$SITE_REPOS")
	OUT=$(env "${site[@]}" PATH="$T/bin:$PATH" GH_CALLS=$T/calls GH_FIXTURES=$T/fx GH_TOKEN=${TOKEN-test-token} \
		GITHUB_REPOSITORY=$R GITHUB_SERVER_URL=https://github.com \
		bash "$RELEASE" "$@" 2>&1)
	RC=$?
}

ok() { echo "ok   $1"; }
bad() {
	echo "FAIL $1: $2"
	echo "$OUT" | sed 's/^/     | /'
	fail=1
}

expect_rc() { [[ $RC == "$2" ]] && ok "$1" || bad "$1" "exit $RC, want $2"; }
expect_out() { [[ $OUT == *"$2"* ]] && ok "$1" || bad "$1" "output lacks '$2'"; }
expect_no_calls() { [[ ! -s $T/calls ]] && ok "$1" || bad "$1" "gh was called: $(<"$T/calls")"; }
expect_no_writes() {
	local w
	w=$(awk '$1 != "GET"' "$T/calls")
	[[ -z $w ]] && ok "$1" || bad "$1" "wrote: $w"
}

# body_of "METHOD PATH": the JSON body of the first such call.
body_of() {
	awk -v k="$1 " 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }' "$T/calls"
}

# expect_body NAME "METHOD PATH" JQ-PREDICATE
expect_body() {
	local b
	b=$(body_of "$2")
	if [[ -z $b ]]; then
		bad "$1" "no call '$2'; calls were: $(<"$T/calls")"
	elif jq -e "$3" <<<"$b" >/dev/null; then
		ok "$1"
	else
		bad "$1" "'$2' body $b fails $3"
	fi
}

call_line() { awk -v k="$1" 'index($0, k) == 1 { print NR; exit }' "$T/calls"; }

# A repository with releases up to v0.1.14, where v0.1.9 sorts below it only
# by version order and an rc tag is not a release.
tags_fixture() {
	fx GET "repos/$R/git/matching-refs/tags/v" \
		'[{"ref":"refs/tags/v0.1.0"},{"ref":"refs/tags/v0.1.14"},{"ref":"refs/tags/v0.1.9"},{"ref":"refs/tags/v0.2.0-rc1"}]'
}

prepare_fixtures() {
	tags_fixture
	fx GET "repos/$R/pulls?state=open&head=core-owner:release/$TAG" '[]'
	fx GET "repos/$R/git/ref/heads/main" "{\"object\":{\"sha\":\"$MAIN\",\"type\":\"commit\"}}"
	fx GET "repos/$R/git/commits/$MAIN" "{\"sha\":\"$MAIN\",\"tree\":{\"sha\":\"$MAIN_TREE\"}}"
	fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MAIN" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
	fx POST "repos/$R/git/trees" '{"sha":"7777777777777777777777777777777777777777"}'
	fx POST "repos/$R/git/commits" '{"sha":"8888888888888888888888888888888888888888"}'
	fx POST "repos/$R/git/refs" '{"ref":"refs/heads/release/v0.1.15"}'
	fx POST "repos/$R/pulls" "{\"html_url\":\"https://github.com/$R/pull/20\"}"
}

# site_fixtures SITE GITMODULES-URL PINNED-SHA: a site on main whose core
# submodule points at PINNED-SHA, with every write answered.
site_fixtures() {
	local s=$1 url=$2 pinned=$3 head=9999999999999999999999999999999999999999 gm
	gm=$(printf '[submodule "core"]\n\tpath = core\n\turl = %s\n' "$url" | base64 | tr -d '\n')
	fx GET "repos/$s" '{"default_branch":"main"}'
	fx GET "repos/$s/git/ref/heads/main" "{\"object\":{\"sha\":\"$head\"}}"
	fx GET "repos/$s/contents/.gitmodules?ref=$head" "{\"type\":\"file\",\"content\":\"$gm\"}"
	fx GET "repos/$s/contents/core?ref=$head" "{\"type\":\"submodule\",\"sha\":\"$pinned\"}"
	fx GET "repos/$s/pulls?state=open&head=${s%%/*}:core-$TAG" '[]'
	fx GET "repos/$s/git/commits/$head" '{"tree":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
	fx POST "repos/$s/git/trees" '{"sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'
	fx POST "repos/$s/git/commits" '{"sha":"cccccccccccccccccccccccccccccccccccccccc"}'
	fx POST "repos/$s/git/refs" "{\"ref\":\"refs/heads/core-$TAG\"}"
	fx POST "repos/$s/pulls" "{\"html_url\":\"https://github.com/$s/pull/3\"}"
}

tag_ref_fixture() {
	fx GET "repos/$R/git/ref/tags/$TAG" "{\"object\":{\"type\":\"tag\",\"sha\":\"$TAG_OBJ\"}}"
	fx GET "repos/$R/git/tags/$TAG_OBJ" "{\"object\":{\"type\":\"commit\",\"sha\":\"$MERGE\"}}"
}

merged_pr() {
	fx GET "repos/$R/pulls/$1" "{\"merged\":${3:-true},\"merge_commit_sha\":\"$MERGE\",\"base\":{\"ref\":\"main\"},\"head\":{\"ref\":\"$2\",\"repo\":{\"full_name\":\"$R\"}}}"
}

# --- tag validation -------------------------------------------------------

for bad_tag in v1 v1.2 1.2.3 v01.2.3 v1.02.3 v1.2.03 v1.2.3-rc1 V1.2.3 'v1.2.3 ' '' release-3; do
	for sub in prepare pin; do
		reset
		SITE_REPOS=core-owner/site-a run "$sub" "$bad_tag"
		expect_rc "$sub refuses malformed tag '$bad_tag' with exit 2" 2
		expect_out "$sub names the tag form for '$bad_tag'" 'v{major}.{minor}.{patch}'
		expect_no_calls "$sub makes no call for malformed tag '$bad_tag'"
	done
done
for bad_pr in abc 0 -1 '1;x' ''; do
	reset
	run tag "$bad_pr"
	expect_rc "tag refuses pull request '$bad_pr' with exit 2" 2
	expect_no_calls "tag makes no call for pull request '$bad_pr'"
done

reset
run prepare
expect_rc 'a missing argument exits 2' 2

reset
TOKEN='' run prepare "$TAG"
expect_rc 'an empty GH_TOKEN fails' 1
expect_out 'an empty GH_TOKEN names SHIPYARD_APP_ID' SHIPYARD_APP_ID
expect_out 'an empty GH_TOKEN names SHIPYARD_APP_KEY' SHIPYARD_APP_KEY
expect_no_calls 'an empty GH_TOKEN makes no call'

# --- prepare ---------------------------------------------------------------

reset
prepare_fixtures
fx GET "repos/$R/git/ref/tags/v0.1.14" '{"object":{"type":"tag","sha":"x"}}'
run prepare v0.1.14
expect_rc 'prepare refuses an existing tag' 1
expect_out 'prepare names the existing tag' 'v0.1.14 already exists'
expect_out 'prepare says what to do about an existing tag' 'next:'
expect_no_writes 'prepare writes nothing for an existing tag'

reset
prepare_fixtures
run prepare v0.1.9
expect_rc 'prepare refuses v0.1.9 after v0.1.14' 1
expect_out 'prepare names the newest release' 'newest release, v0.1.14'
expect_no_writes 'prepare writes nothing for a non-increasing tag'

reset
fx GET "repos/$R/git/ref/tags/$TAG" '{"message":"Server Error"}' 500
run prepare "$TAG"
expect_rc 'prepare fails when it cannot tell whether the tag exists' 1
expect_out 'prepare carries GitHub message' 'GitHub said: Server Error'
expect_no_writes 'prepare writes nothing when the tag check errors'

reset
prepare_fixtures
run prepare "$TAG"
expect_rc 'prepare succeeds' 0
expect_body 'prepare copies the default skin blob to the released path' "POST repos/$R/git/trees" \
	".base_tree == \"$MAIN_TREE\" and .tree == [{path: \"src/lib/skin/released/$TAG.yaml\", mode: \"100644\", type: \"blob\", sha: \"$SKIN_BLOB\"}]"
expect_body 'prepare commits on main with the release message' "POST repos/$R/git/commits" \
	".message == \"release $TAG\" and .parents == [\"$MAIN\"] and .tree == \"7777777777777777777777777777777777777777\""
expect_body 'prepare creates release/<tag> at that commit' "POST repos/$R/git/refs" \
	".ref == \"refs/heads/release/$TAG\" and .sha == \"8888888888888888888888888888888888888888\""
expect_body 'prepare opens the release PR into main' "POST repos/$R/pulls" \
	".title == \"release $TAG\" and .head == \"release/$TAG\" and .base == \"main\""
expect_body 'the release PR body names the tag and the previous release' "POST repos/$R/pulls" \
	".body | contains(\"$TAG\") and contains(\"v0.1.14\")"
expect_body 'the release PR body links the compare view' "POST repos/$R/pulls" \
	".body | contains(\"https://github.com/$R/compare/v0.1.14...$TAG\")"
if [[ -n $(awk '$1 != "GET" && $2 !~ /^repos\/core-owner\/core\//' "$T/calls") ]]; then
	bad 'prepare writes only to this repository' "$(<"$T/calls")"
else
	ok 'prepare writes only to this repository'
fi
expect_out 'prepare reports the PR' "https://github.com/$R/pull/20"

reset
prepare_fixtures
fx GET "repos/$R/pulls?state=open&head=core-owner:release/$TAG" "[{\"html_url\":\"https://github.com/$R/pull/20\"}]"
run prepare "$TAG"
expect_rc 'a second prepare succeeds' 0
expect_out 'a second prepare reports the open PR' "https://github.com/$R/pull/20"
expect_no_writes 'a second prepare writes nothing'

# --- tag -------------------------------------------------------------------

reset
merged_pr 20 "release/$TAG" false
run tag 20
expect_rc 'tag ignores an unmerged PR' 0
expect_out 'tag says the PR is not merged' 'not merged'
expect_no_writes 'tag writes nothing for an unmerged PR'

reset
merged_pr 21 feature/thing
run tag 21
expect_rc 'tag ignores a non-release branch' 0
expect_out 'tag says the branch is not a release branch' 'not a release/ branch'
expect_no_writes 'tag writes nothing for a non-release branch'

reset
merged_pr 22 release/v0.1
run tag 22
expect_rc 'tag ignores a malformed release branch' 0
expect_out 'tag says the branch name is malformed' 'nothing to tag'
expect_no_writes 'tag writes nothing for a malformed release branch'
[[ $(grep -c . <<<"$OUT") == 1 ]] && ok 'tag says why in one line' || bad 'tag says why in one line' 'more than one line'

reset
fx GET "repos/$R/pulls/23" "{\"merged\":true,\"merge_commit_sha\":\"$MERGE\",\"base\":{\"ref\":\"main\"},\"head\":{\"ref\":\"release/$TAG\",\"repo\":{\"full_name\":\"someone/fork\"}}}"
run tag 23
expect_rc 'tag ignores a release branch from a fork' 0
expect_no_writes 'tag writes nothing for a fork'

reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx GET "repos/$R/contents/src/lib/skin/released/$TAG.yaml?ref=$MERGE" '{"type":"file","sha":"dddddddddddddddddddddddddddddddddddddddd"}'
run tag 20
expect_rc 'tag refuses a skin copy that differs' 1
expect_out 'tag names the differing copy' "src/lib/skin/released/$TAG.yaml"
expect_no_writes 'tag writes nothing for a differing copy'

reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
run tag 20
expect_rc 'tag refuses a merge with no skin copy' 1
expect_no_writes 'tag writes nothing without a skin copy'

reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/git/ref/tags/$TAG" '{"object":{"type":"tag","sha":"x"}}'
run tag 20
expect_rc 'tag refuses an existing tag' 1
expect_out 'tag names the existing tag' "$TAG already exists"
expect_no_writes 'tag never moves an existing tag'

reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx GET "repos/$R/contents/src/lib/skin/released/$TAG.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx POST "repos/$R/git/tags" "{\"sha\":\"$TAG_OBJ\"}"
fx POST "repos/$R/git/refs" "{\"ref\":\"refs/tags/$TAG\"}"
site_fixtures core-owner/site-a "https://github.com/$R.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run tag 20
expect_rc 'tag tags and pins' 0
expect_body 'tag creates an annotated tag on the merge commit' "POST repos/$R/git/tags" \
	".tag == \"$TAG\" and .message == \"$TAG\" and .object == \"$MERGE\" and .type == \"commit\""
expect_body 'tag points refs/tags/<tag> at the tag object' "POST repos/$R/git/refs" \
	".ref == \"refs/tags/$TAG\" and .sha == \"$TAG_OBJ\""
expect_body 'tag then pins the site to the merge commit' 'POST repos/core-owner/site-a/git/trees' \
	".tree == [{path: \"core\", mode: \"160000\", type: \"commit\", sha: \"$MERGE\"}]"
t_line=$(call_line "POST repos/$R/git/refs")
p_line=$(call_line 'POST repos/core-owner/site-a/pulls')
[[ -n $t_line && -n $p_line && $t_line -lt $p_line ]] && ok 'tag pins only after the tag exists' ||
	bad 'tag pins only after the tag exists' "tag ref at call ${t_line:-none}, pin PR at ${p_line:-none}"

# --- pin -------------------------------------------------------------------

reset
tag_ref_fixture
run pin "$TAG"
expect_rc 'pin with SITE_REPOS unset exits 0' 0
expect_out 'pin says no site is configured' 'no site is configured'
expect_no_writes 'pin writes nothing with no site'

reset
tag_ref_fixture
SITE_REPOS='   ' run pin "$TAG"
expect_rc 'pin with blank SITE_REPOS exits 0' 0
expect_out 'pin with blank SITE_REPOS says no site is configured' 'no site is configured'

reset
tag_ref_fixture
site_fixtures core-owner/site-a "https://github.com/$R.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'pin opens a pin PR' 0
expect_body 'pin changes only the core gitlink, on the site default branch tree' 'POST repos/core-owner/site-a/git/trees' \
	".base_tree == \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\" and .tree == [{path: \"core\", mode: \"160000\", type: \"commit\", sha: \"$MERGE\"}]"
expect_body 'pin commits on the site head with the core message' 'POST repos/core-owner/site-a/git/commits' \
	".message == \"core $TAG\" and .parents == [\"9999999999999999999999999999999999999999\"]"
expect_body 'pin writes its own branch' 'POST repos/core-owner/site-a/git/refs' \
	".ref == \"refs/heads/core-$TAG\" and .sha == \"cccccccccccccccccccccccccccccccccccccccc\""
expect_body 'pin opens the PR into the default branch' 'POST repos/core-owner/site-a/pulls' \
	".title == \"core $TAG\" and .head == \"core-$TAG\" and .base == \"main\""
expect_body 'the pin PR links upgrading.md and the compare view' 'POST repos/core-owner/site-a/pulls' \
	".body | contains(\"docs/upgrading.md\") and contains(\"/compare/$OLD_PIN...$TAG\")"
w=$(awk '$1 != "GET" { print $1, $2 }' "$T/calls" | sort | tr '\n' ',')
want="POST repos/core-owner/site-a/git/commits,POST repos/core-owner/site-a/git/refs,POST repos/core-owner/site-a/git/trees,POST repos/core-owner/site-a/pulls,"
[[ $w == "$want" ]] && ok 'pin makes exactly four writes, all in the site' || bad 'pin makes exactly four writes, all in the site' "wrote $w"

reset
tag_ref_fixture
fx GET "repos/$R/releases/tags/$TAG" "{\"html_url\":\"https://github.com/$R/releases/tag/$TAG\"}"
site_fixtures core-owner/site-a "git@github.com:Core-Owner/Core.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'pin accepts an ssh submodule URL naming this repository' 0
expect_body 'the pin PR links the release notes when they exist' 'POST repos/core-owner/site-a/pulls' \
	".body | contains(\"/releases/tag/$TAG\")"

reset
tag_ref_fixture
site_fixtures core-owner/site-a "https://github.com/core-owner/other.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'pin refuses a submodule naming another repository' 1
expect_out 'pin names the foreign URL' 'core-owner/other'
expect_no_writes 'pin writes nothing to a site whose submodule names another repository'

reset
tag_ref_fixture
site_fixtures core-owner/site-a "https://github.com/$R.git" "$MERGE"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'pin skips a site already on the commit' 0
expect_out 'pin reports the site already on the tag' 'already on'
expect_no_writes 'pin writes nothing to a site already on the commit'

reset
tag_ref_fixture
site_fixtures core-owner/site-a "https://github.com/$R.git" "$OLD_PIN"
fx GET "repos/core-owner/site-a/pulls?state=open&head=core-owner:core-$TAG" '[{"html_url":"https://github.com/core-owner/site-a/pull/2"}]'
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'pin skips a site with core-<tag> open' 0
expect_out 'pin reports the open pin PR' 'site-a/pull/2'
expect_no_writes 'pin writes nothing to a site with core-<tag> open'

reset
tag_ref_fixture
site_fixtures core-owner/site-b "https://github.com/$R.git" "$OLD_PIN"
SITE_REPOS='core-owner/site-a core-owner/site-b' run pin "$TAG"
expect_rc 'pin exits non-zero when a site fails' 1
expect_out 'pin names the failed site' 'no pin pull request for core-owner/site-a'
expect_out 'pin carries GitHub message for the failed site' 'GitHub said: Not Found'
[[ -n $(call_line 'POST repos/core-owner/site-b/pulls') ]] && ok 'pin continues past a failed site' ||
	bad 'pin continues past a failed site' "no PR in site-b: $(<"$T/calls")"

reset
tag_ref_fixture
SITE_REPOS='not-a-repo' run pin "$TAG"
expect_rc 'pin fails a malformed SITE_REPOS entry' 1
expect_out 'pin names the malformed entry' 'not-a-repo'

# --- workflow --------------------------------------------------------------
# Read as text, since no YAML parser is guaranteed on the runner; each check
# names the line form it expects.

WF=$(dirname -- "$RELEASE")/../.github/workflows/release.yml
OUT=$(<"$WF")
runs=$(awk '/^[[:space:]]*run:/ { sub(/^[[:space:]]*run:[[:space:]]*/, ""); print }' "$WF")
bad_runs=$(grep -vE '^bash scripts/release\.sh (prepare "\$TAG"|tag "\$PR")$' <<<"$runs")
[[ -n $runs && -z $bad_runs ]] && ok 'every run: block only calls scripts/release.sh' ||
	bad 'every run: block only calls scripts/release.sh' "found: ${bad_runs:-no run: line}"
grep -q '|' <<<"$(awk '/^[[:space:]]*run:[[:space:]]*[|>]/' "$WF")" &&
	bad 'no run: block is multi-line' 'a run: | or run: > block exists' || ok 'no run: block is multi-line'
perms=$(awk '/^permissions:/ { p = 1; next } p && /^[^[:space:]]/ { p = 0 } p && NF { print }' "$WF" | tr -d ' ')
[[ $perms == contents:read ]] && ok 'GITHUB_TOKEN gets contents: read and nothing else' ||
	bad 'GITHUB_TOKEN gets contents: read and nothing else' "permissions: $perms"
grep -q 'permissions:' <<<"$(sed '/^permissions:/d' "$WF")" &&
	bad 'no job widens permissions' 'a job-level permissions: exists' || ok 'no job widens permissions'
expect_out 'the workflow serializes runs' 'group: release'
expect_out 'a queued release never cancels a running one' 'cancel-in-progress: false'
expect_out 'later events never replace a pending release run' 'queue: max'
pins=$(grep -E 'uses: actions/create-github-app-token@' "$WF")
[[ -n $pins ]] && ! grep -qvE '@[0-9a-f]{40}$' <<<"$pins" && ok 'create-github-app-token is pinned to a commit sha' ||
	bad 'create-github-app-token is pinned to a commit sha' "$pins"
expect_out 'the token is minted from SHIPYARD_APP_ID' 'secrets.SHIPYARD_APP_ID }}'
expect_out 'the token is minted from SHIPYARD_APP_KEY' 'secrets.SHIPYARD_APP_KEY }}'
expect_out 'the token covers the owner, so site repositories too' 'owner: ${{ github.repository_owner }}'
expect_out 'prepare runs on dispatch with a required tag' 'required: true'
expect_out 'a dispatched run is titled with its tag' "format('Release {0}', inputs.tag)"
expect_out 'tag runs when a PR closes' 'types: [closed]'
expect_out 'tag runs only for release/v branches' "startsWith(github.event.pull_request.head.ref, 'release/v')"
expect_out 'pin reads SITE_REPOS from the repository variable' 'SITE_REPOS: ${{ vars.SITE_REPOS }}'
grep -qE '/(git/)?push|--admin|merge' <<<"$runs" && bad 'the workflow never pushes or merges' "$runs" || ok 'the workflow never pushes or merges'

# --- docs ------------------------------------------------------------------

OUT=$(<"$(dirname -- "$RELEASE")/../docs/releasing.md")
expect_out 'releasing.md dispatches the workflow' 'gh workflow run release.yml -f tag='
expect_out 'releasing.md says to approve and merge the release PR' 'Approve and merge the release pull request'
expect_out 'releasing.md says to merge each pin PR' 'approve and merge the pin pull request'
expect_out 'releasing.md then promotes' '[Promoting to production](#promoting-to-production)'
expect_out 'releasing.md names the App permissions' 'Contents: write and Pull requests: write'
expect_out 'releasing.md limits the installation' 'on those only'
expect_out 'releasing.md names SHIPYARD_APP_ID' 'SHIPYARD_APP_ID'
expect_out 'releasing.md names SHIPYARD_APP_KEY' 'SHIPYARD_APP_KEY'
expect_out 'releasing.md names SITE_REPOS' '`SITE_REPOS`'
expect_out 'releasing.md keeps the manual fallback' '### Releasing by hand'
# zsh, the shell most maintainers paste into, reads "$tag:s..." as its :s
# substitution modifier, so the check would compare the tag with itself.
expect_out 'releasing.md fallback compares the skin under zsh too' '"${tag}:skin/default/skin.yaml" "${tag}:src/lib/skin/released/$tag.yaml"'
expect_out 'releasing.md says v0.1.1 through v0.1.14 shipped without a skin' '`v0.1.1` through `v0.1.14` shipped without that copy'
expect_out 'releasing.md says the workflow restores it' 'first release cut through the release workflow is the first to carry it again'

# --- regressions sent back by review ---------------------------------------
# Committed as the review wrote them; the Python cases run from the repository
# root, as they were reproduced.

ROOT=$(cd -- "$(dirname -- "$RELEASE")/.." && pwd)

# pyreg NAME: runs the Python on stdin from the repository root.
pyreg() {
	OUT=$(cd "$ROOT" && python3 - 2>&1)
	RC=$?
	expect_rc "$1" 0
}

pyreg 'R5 later events never evict a queued tag/pin run' <<'PY'
from pathlib import Path
import re

text = Path(".github/workflows/release.yml").read_text()
block = re.search(r"(?m)^concurrency:\n((?:[ \t].*\n|\n)*)", text).group(1)
setting = re.search(r"(?m)^\s+queue:\s*(\w+)", block)
queue = setting.group(1) if setting else "single"
pending = []
for event in ["merged-release-pr", "closed-unrelated-pr"]:
    if queue == "single":
        pending.clear()
    pending.append(event)
print(f"queue={queue}; pending={pending}")
assert "merged-release-pr" in pending, "R5: queued tag/pin run was canceled"
PY

pyreg 'R7 the manual fallback never pushes a tag that failed its skin check' <<'PY'
import os
from pathlib import Path
import re
import subprocess
import tempfile

text = Path("docs/releasing.md").read_text().split("### Releasing by hand", 1)[1]
commands = re.findall(r"```bash\n(.*?)\n```", text, re.S)[1]
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    stub = root / "git"
    stub.write_text('''#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GIT_CALLS"
if [[ $1 == diff ]]; then
    echo 'skin copy differs' >&2
    exit 1
fi
''')
    stub.chmod(0o755)
    log = root / "calls"
    env = dict(os.environ, PATH=f"{root}:{os.environ['PATH']}",
               GIT_CALLS=str(log), tag="v0.2.0")
    result = subprocess.run(["bash", "-c", commands], env=env,
                            capture_output=True, text=True)
    calls = log.read_text()
    print(f"exit={result.returncode}\n{result.stderr}{calls}")
    assert not any(line.startswith("push ") for line in calls.splitlines()), \
        "R7: manual fallback pushed the tag after the skin check failed"
PY

reset
tag_ref_fixture
fx GET "repos/$R/releases/tags/$TAG" '{"message":"Server Error"}' 500
site_fixtures core-owner/site-a "https://github.com/$R.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'R1 release lookup failure exits nonzero' 1
expect_out 'R1 release lookup failure preserves the GitHub message' 'Server Error'
expect_out 'R1 release lookup failure gives a next step' 'next:'

reset
SITE_REPOS='' run pin "$TAG"
expect_rc 'R4 empty SITE_REPOS needs neither an existing tag nor API success' 0
expect_out 'R4 empty SITE_REPOS explains the no-op' 'no site is configured'
expect_no_calls 'R4 empty SITE_REPOS makes no GitHub calls'

reset
TOKEN='' SITE_REPOS='' run pin "$TAG"
expect_rc 'R4 empty SITE_REPOS requires no token' 0

reset
prepare_fixtures
fx GET "repos/$R/git/matching-refs/tags/v" '[{"ref":"refs/tags/v18446744073709551616.0.0"}]'
run prepare "$TAG"
expect_rc 'R2 semver refuses a release below a large major version' 1
expect_no_writes 'R2 semver refusal makes no writes'

# The rest of the comparator's matrix: a longer component wins whatever its
# digits, equal lengths compare digit by digit, and an equal version is refused.
for newest in v0.1.150 v0.9.0 v0.1.15 v1.0.0 v18446744073709551616.0.0; do
	reset
	prepare_fixtures
	fx GET "repos/$R/git/matching-refs/tags/v" "[{\"ref\":\"refs/tags/$newest\"}]"
	run prepare "$TAG"
	expect_rc "semver refuses $TAG after $newest" 1
	expect_no_writes "semver refusal after $newest makes no writes"
done
for newest in v0.1.9 v0.0.99999999999999999999 v0.1.14; do
	reset
	prepare_fixtures
	fx GET "repos/$R/git/matching-refs/tags/v" "[{\"ref\":\"refs/tags/$newest\"}]"
	run prepare "$TAG"
	expect_rc "semver accepts $TAG after $newest" 0
done

reset
TOKEN='' SITE_REPOS=$' \t\n ' run pin "$TAG"
expect_rc 'whitespace-only SITE_REPOS is no site' 0
expect_no_calls 'whitespace-only SITE_REPOS makes no GitHub calls'

reset
TOKEN='' SITE_REPOS='' run pin 'v1.02.0'
expect_rc 'pin with no sites still validates the tag first' 2

reset
TOKEN='' SITE_REPOS='' run tag 7
expect_rc 'tag with no sites still needs the App token' 1
expect_out 'tag names the missing secrets' 'SHIPYARD_APP_ID and SHIPYARD_APP_KEY'
expect_no_calls 'tag without a token makes no GitHub calls'

reset
tag_ref_fixture
site_fixtures core-owner/site-a "https://github.com/$R.git" "$OLD_PIN"
SITE_REPOS=core-owner/site-a run pin "$TAG"
expect_rc 'release notes absent (404) still pins' 0
expect_body 'release notes absent links the compare view' "POST repos/core-owner/site-a/pulls" \
	".body | contains(\"compare/$OLD_PIN...$TAG\")"


# --- R4: SITE_REPOS truly omitted ------------------------------------------

reset
OUT=$(env -u SITE_REPOS -u GH_TOKEN -u GITHUB_REPOSITORY \
    PATH="$T/bin:$PATH" GH_CALLS="$T/calls" GH_FIXTURES="$T/fx" \
    bash "$RELEASE" pin "$TAG" 2>&1)
RC=$?
expect_rc 'R4 truly unset SITE_REPOS exits zero without credentials' 0
expect_out 'R4 truly unset SITE_REPOS explains the no-op' 'no site is configured'
expect_no_calls 'R4 truly unset SITE_REPOS makes no GitHub calls'

reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx GET "repos/$R/contents/src/lib/skin/released/$TAG.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx POST "repos/$R/git/tags" "{\"sha\":\"$TAG_OBJ\"}"
fx POST "repos/$R/git/refs" "{\"ref\":\"refs/tags/$TAG\"}"
OUT=$(env -u SITE_REPOS PATH="$T/bin:$PATH" GH_CALLS="$T/calls" GH_FIXTURES="$T/fx" \
    GH_TOKEN=test-token GITHUB_REPOSITORY="$R" GITHUB_SERVER_URL=https://github.com \
    bash "$RELEASE" tag 20 2>&1)
RC=$?
expect_rc 'R4 tag completes with SITE_REPOS truly unset' 0
expect_out 'R4 tag reports no configured sites after tagging' 'no site is configured'
expect_body 'R4 tag still creates its annotated tag ref' "POST repos/$R/git/refs" \
    ".ref == \"refs/tags/$TAG\" and .sha == \"$TAG_OBJ\""

# Through the shared helper: an omitted variable must reach the child omitted.
reset
merged_pr 20 "release/$TAG"
fx GET "repos/$R/contents/skin/default/skin.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx GET "repos/$R/contents/src/lib/skin/released/$TAG.yaml?ref=$MERGE" "{\"type\":\"file\",\"sha\":\"$SKIN_BLOB\"}"
fx POST "repos/$R/git/tags" "{\"sha\":\"$TAG_OBJ\"}"
fx POST "repos/$R/git/refs" "{\"ref\":\"refs/tags/$TAG\"}"
run tag 20
expect_rc 'tag via run() with SITE_REPOS omitted exits 0' 0
expect_out 'tag via run() with SITE_REPOS omitted says no site' 'no site is configured'
exit $fail
