#!/usr/bin/env bash
#
# Cuts a core release and opens each site's pin PR, as docs/releasing.md
# describes. .github/workflows/release.yml calls it; every write goes through a
# pull request a person approves, and nothing here merges, pushes to a default
# branch, or moves or deletes a tag.
#
# Usage:
#   scripts/release.sh prepare <tag>   open the release PR for <tag>
#   scripts/release.sh tag <pr>        tag a merged release PR, then pin
#   scripts/release.sh pin <tag>       open a pin PR in every site in SITE_REPOS
#
# Environment:
#   GH_TOKEN           token `gh api` authenticates with (the shipyard App's)
#   GITHUB_REPOSITORY  this repository, owner/name
#   GITHUB_SERVER_URL  defaults to https://github.com
#   SITE_REPOS         space-separated owner/name of each site repository (pin)
#
# Exit status: 0 done or nothing to do, 1 a GitHub call or check failed,
# 2 bad usage or a malformed argument.

set -uo pipefail

readonly TAG_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly REPO_RE='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
readonly SKIN=skin/default/skin.yaml
readonly RELEASED=src/lib/skin/released
SERVER=${GITHUB_SERVER_URL:-https://github.com}
SERVER=${SERVER%/}
# Omitted and empty both mean no site; reading it once here keeps every later
# expansion safe under nounset.
SITE_REPOS=${SITE_REPOS-}

say() { printf 'release: %s\n' "$*"; }

usage() {
	printf 'usage: %s prepare <tag> | tag <pr> | pin <tag>\n' "${0##*/}" >&2
	exit 2
}

# Whoever reads this is looking at a failed workflow run with no other context,
# so every failure carries GitHub's own words and what to do next.
fail() {
	local what=$1 next=$2 msg
	msg=$(api_message)
	printf 'release: %s\n' "$what" >&2
	[[ -n $msg ]] && printf '  GitHub said: %s\n' "$msg" >&2
	printf '  next: %s\n' "$next" >&2
	exit 1
}

forget_response() { API_BODY='' API_ERR=''; }

check_tag() {
	[[ $1 =~ $TAG_RE ]] && return
	printf 'release: %q is not a release tag; expected v{major}.{minor}.{patch} with no leading zeros, e.g. v0.2.0\n' "$1" >&2
	exit 2
}

check_env() {
	forget_response
	if [[ ! ${GITHUB_REPOSITORY:-} =~ $REPO_RE ]]; then
		fail "GITHUB_REPOSITORY is '${GITHUB_REPOSITORY:-}', not owner/name" \
			'run this from the release workflow, or export GITHUB_REPOSITORY=owner/name'
	fi
	REPO=$GITHUB_REPOSITORY
	if [[ -z ${GH_TOKEN:-} ]]; then
		fail 'GH_TOKEN is empty, so no GitHub App token was minted' \
			"set the repository secrets SHIPYARD_APP_ID and SHIPYARD_APP_KEY to the shipyard App's ID and private key (docs/releasing.md)"
	fi
}

# Results land in globals rather than on stdout because a caller needs the
# body, gh's stderr and the HTTP status together, and a $(...) keeps only one.
api() {
	local method=$1 path=$2 errf rc
	errf=$(mktemp) || exit 1
	if (($# > 2)); then
		API_BODY=$(printf '%s' "$3" | gh api --method "$method" "$path" --input - 2>"$errf")
	else
		API_BODY=$(gh api --method "$method" "$path" 2>"$errf")
	fi
	rc=$?
	API_ERR=$(<"$errf")
	rm -f "$errf"
	API_STATUS=''
	[[ $API_ERR =~ \(HTTP\ ([0-9]{3})\) ]] && API_STATUS=${BASH_REMATCH[1]}
	return $rc
}

api_message() {
	local m
	m=$(jq -r '[.message // empty, (.errors // [] | .[] | if type == "object" then .message // .code // empty else . end)] | map(select(. != "")) | join("; ")' <<<"${API_BODY:-}" 2>/dev/null)
	[[ -n $m ]] || m=${API_ERR:-}
	printf '%s' "$m"
}

field() { jq -r "$1" <<<"$API_BODY"; }

# Anything but a 200 or a 404 fails the run: treating an outage as "no such
# tag" would let prepare reuse a version.
tag_exists() {
	api GET "repos/$REPO/git/ref/tags/$1" && return 0
	[[ $API_STATUS == 404 ]] && return 1
	fail "could not check whether tag $1 exists in $REPO" 'check the token can read this repository, then run again'
}

newest_tag() {
	local refs t best=''
	api GET "repos/$REPO/git/matching-refs/tags/v" ||
		fail "could not list the tags of $REPO" 'check the token can read this repository, then run again'
	refs=$(field '.[].ref') || fail "unexpected tag list from $REPO" 'run again; report it if it persists'
	while IFS= read -r t; do
		t=${t#refs/tags/}
		[[ $t =~ $TAG_RE ]] || continue
		if [[ -z $best ]] || newer "$t" "$best"; then best=$t; fi
	done <<<"$refs"
	printf '%s' "$best"
}

# TAG_RE puts no bound on a component and forbids leading zeros, so the longer
# digit string is the larger number and equal lengths compare as strings.
# Shell arithmetic would wrap past 2^63 and misorder valid tags.
newer() {
	local -a a b
	local i x y LC_ALL=C
	IFS=. read -ra a <<<"${1#v}"
	IFS=. read -ra b <<<"${2#v}"
	for i in 0 1 2; do
		x=${a[i]} y=${b[i]}
		if ((${#x} != ${#y})); then
			((${#x} > ${#y}))
			return
		fi
		[[ $x == "$y" ]] && continue
		[[ $x > $y ]]
		return
	done
	return 1
}

open_pr_url() {
	local repo=$1 branch=$2
	api GET "repos/$repo/pulls?state=open&head=${repo%%/*}:$branch" ||
		fail "could not list open pull requests in $repo" 'check the token can read pull requests there, then run again'
	field '.[0].html_url // empty'
}

# Blob shas compare bytes without fetching them; an absent file prints nothing.
blob_sha() {
	if api GET "repos/$REPO/contents/$2?ref=$1"; then
		field 'if type == "object" and .type == "file" then .sha else empty end'
		return
	fi
	[[ $API_STATUS == 404 ]] && return 0
	fail "could not read $2 at $1 in $REPO" 'check the token can read this repository, then run again'
}

cmd_prepare() {
	local tag=$1 prev head tree blob newtree commit branch=release/$1 url body
	check_tag "$tag"
	check_env

	if tag_exists "$tag"; then
		forget_response
		fail "tag $tag already exists in $REPO" 'a tag is never reused: dispatch the release again with the next version'
	fi
	prev=$(newest_tag) || exit 1
	if [[ -n $prev ]] && ! newer "$tag" "$prev"; then
		forget_response
		fail "$tag is not newer than the newest release, $prev" "dispatch the release with a version above $prev"
	fi
	url=$(open_pr_url "$REPO" "$branch") || exit 1
	if [[ -n $url ]]; then
		say "$branch already has an open pull request, $url; nothing written"
		return 0
	fi

	api GET "repos/$REPO/git/ref/heads/main" || fail "could not read main in $REPO" 'check the token can read this repository, then run again'
	head=$(field .object.sha)
	api GET "repos/$REPO/git/commits/$head" || fail "could not read commit $head" 'run again; report it if it persists'
	tree=$(field .tree.sha)
	blob=$(blob_sha "$head" "$SKIN") || exit 1
	[[ -n $blob ]] || fail "$SKIN is missing at $head on main" "restore $SKIN on main, then dispatch again"

	# The copy reuses the default skin's blob, so its bytes are identical by
	# construction rather than by a decode and re-encode.
	api POST "repos/$REPO/git/trees" "$(jq -nc --arg b "$tree" --arg p "$RELEASED/$tag.yaml" --arg s "$blob" \
		'{base_tree: $b, tree: [{path: $p, mode: "100644", type: "blob", sha: $s}]}')" ||
		fail "could not create the tree for $RELEASED/$tag.yaml" 'check the App has contents write on this repository, then dispatch again'
	newtree=$(field .sha)
	api POST "repos/$REPO/git/commits" "$(jq -nc --arg m "release $tag" --arg t "$newtree" --arg p "$head" \
		'{message: $m, tree: $t, parents: [$p]}')" ||
		fail "could not create the commit 'release $tag'" 'check the App has contents write on this repository, then dispatch again'
	commit=$(field .sha)
	api POST "repos/$REPO/git/refs" "$(jq -nc --arg r "refs/heads/$branch" --arg s "$commit" '{ref: $r, sha: $s}')" ||
		fail "could not create branch $branch" "if $branch is left from an abandoned release, delete it, then dispatch again"

	if [[ -n $prev ]]; then
		body="Releases \`$tag\`. The previous release is \`$prev\`.

Changes since \`$prev\`: $SERVER/$REPO/compare/$prev...$tag (resolves once the merge is tagged; until then, $SERVER/$REPO/compare/$prev...$branch).

Merging tags the merge commit \`$tag\` and opens each site's pin pull request."
	else
		body="Releases \`$tag\`, the first release; there is no previous release tag.

Merging tags the merge commit \`$tag\` and opens each site's pin pull request."
	fi
	api POST "repos/$REPO/pulls" "$(jq -nc --arg t "release $tag" --arg h "$branch" --arg b "$body" \
		'{title: $t, head: $h, base: "main", body: $b}')" ||
		fail "could not open the release pull request from $branch" "open it by hand from $branch into main, titled 'release $tag'"
	say "opened $(field .html_url)"
}

cmd_tag() {
	local pr=$1 merged head_ref head_repo base sha tag skin copy obj
	if [[ ! $pr =~ ^[1-9][0-9]*$ ]]; then
		printf 'release: %q is not a pull request number\n' "$pr" >&2
		exit 2
	fi
	check_env

	api GET "repos/$REPO/pulls/$pr" || fail "could not read pull request #$pr in $REPO" 'check the number and the token, then run again'
	merged=$(field '.merged // false')
	head_ref=$(field '.head.ref // ""')
	head_repo=$(field '.head.repo.full_name // ""')
	base=$(field '.base.ref // ""')
	sha=$(field '.merge_commit_sha // ""')

	if [[ $merged != true ]]; then
		say "#$pr is not merged; nothing to tag"
		return 0
	fi
	if [[ $head_ref != release/* ]]; then
		say "#$pr is from $head_ref, not a release/ branch; nothing to tag"
		return 0
	fi
	tag=${head_ref#release/}
	if [[ ! $tag =~ $TAG_RE ]]; then
		say "#$pr is from $head_ref, whose name is not release/v{major}.{minor}.{patch}; nothing to tag"
		return 0
	fi
	# A fork can name its branch release/v9.9.9 too; only this repository's
	# own release branch, merged into main, is a release.
	if [[ $head_repo != "$REPO" || $base != main ]]; then
		say "#$pr merged $head_repo:$head_ref into $base, not this repository's release branch into main; nothing to tag"
		return 0
	fi

	if tag_exists "$tag"; then
		forget_response
		fail "tag $tag already exists in $REPO, so #$pr's merge commit $sha was not tagged" \
			'a tag is never moved: release the fix as the next version'
	fi
	skin=$(blob_sha "$sha" "$SKIN") || exit 1
	copy=$(blob_sha "$sha" "$RELEASED/$tag.yaml") || exit 1
	if [[ -z $copy || $copy != "$skin" ]]; then
		forget_response
		fail "$RELEASED/$tag.yaml at merge commit $sha is not a copy of $SKIN; $tag was not tagged" \
			'land a fix on main, then dispatch the next version'
	fi

	api POST "repos/$REPO/git/tags" "$(jq -nc --arg t "$tag" --arg s "$sha" '{tag: $t, message: $t, object: $s, type: "commit"}')" ||
		fail "could not create the tag object $tag" 'check the App has contents write on this repository, then re-run this workflow run'
	obj=$(field .sha)
	api POST "repos/$REPO/git/refs" "$(jq -nc --arg r "refs/tags/$tag" --arg s "$obj" '{ref: $r, sha: $s}')" ||
		fail "could not create refs/tags/$tag" 'check no ruleset blocks the App from creating tags, then re-run this workflow run'
	say "tagged $sha as $tag"

	pin_all "$tag" "$sha"
}

cmd_pin() {
	local tag=$1 sha
	check_tag "$tag"
	if no_sites; then
		say 'no site is configured (SITE_REPOS is empty); no pin pull request opened'
		return 0
	fi
	check_env
	api GET "repos/$REPO/git/ref/tags/$tag" ||
		fail "could not read tag $tag in $REPO" "check $tag exists; 'tag' creates it when the release PR merges"
	sha=$(field .object.sha)
	if [[ $(field .object.type) == tag ]]; then
		api GET "repos/$REPO/git/tags/$sha" || fail "could not read the tag object for $tag" 'run again; report it if it persists'
		sha=$(field .object.sha)
	fi
	pin_all "$tag" "$sha"
}

# A failed site is reported and the rest still run, so one misconfigured site
# never holds back the others.
pin_all() {
	local tag=$1 sha=$2 site notes=''
	local -a sites failed=()
	if no_sites; then
		say 'no site is configured (SITE_REPOS is empty); no pin pull request opened'
		return 0
	fi
	read -rd '' -a sites <<<"$SITE_REPOS"
	# A tag without published notes is normal and falls back to the compare
	# view; any other failure is an outage the operator has to see.
	if api GET "repos/$REPO/releases/tags/$tag"; then
		notes=$(field .html_url)
	elif [[ $API_STATUS != 404 ]]; then
		fail "could not read the release notes for $tag in $REPO; no pin pull request opened" \
			"run 'scripts/release.sh pin $tag' with SITE_REPOS set once GitHub answers, as docs/releasing.md says"
	fi
	for site in "${sites[@]}"; do
		(pin_site "$tag" "$sha" "$site" "$notes") || failed+=("$site")
	done
	if ((${#failed[@]})); then
		printf 'release: no pin pull request for %s; each failure is above\n' "${failed[*]}" >&2
		return 1
	fi
}

no_sites() { [[ -z ${SITE_REPOS//[[:space:]]/} ]]; }

# Runs in a subshell, so fail() ends this site and not the loop.
pin_site() {
	local tag=$1 sha=$2 site=$3 notes=$4 branch=core-$1
	local default head tree url gm pinned newtree commit body
	local retry="then run 'scripts/release.sh pin $tag' with SITE_REPOS=$site, as docs/releasing.md says"
	forget_response
	[[ $site =~ $REPO_RE ]] || fail "$site in SITE_REPOS is not owner/name" 'correct the SITE_REPOS repository variable'

	api GET "repos/$site" || fail "$site: could not read the repository" "install the shipyard App on $site; $retry"
	default=$(field .default_branch)
	api GET "repos/$site/git/ref/heads/$default" || fail "$site: could not read branch $default" "check the App can read it; $retry"
	head=$(field .object.sha)

	api GET "repos/$site/contents/.gitmodules?ref=$head" || fail "$site: could not read .gitmodules on $default" "check $site holds core as a submodule at core"
	gm=$(core_url "$(field '.content | gsub("\n"; "") | @base64d')")
	if ! names_repo "$gm"; then
		forget_response
		fail "$site: the core submodule's URL is '${gm:-missing}', not $REPO; refused" "point $site's core submodule at $REPO, or remove $site from SITE_REPOS"
	fi

	api GET "repos/$site/contents/core?ref=$head" || fail "$site: could not read core on $default" "check $site holds core as a submodule at core"
	if [[ $(field '.type // ""') != submodule ]]; then
		forget_response
		fail "$site: core on $default is not a submodule" "restore $site's core submodule"
	fi
	pinned=$(field .sha)
	if [[ $pinned == "$sha" ]]; then
		say "$site: core is already on $tag; skipped"
		return 0
	fi
	url=$(open_pr_url "$site" "$branch") || exit 1
	if [[ -n $url ]]; then
		say "$site: $branch is already open as $url; skipped"
		return 0
	fi

	api GET "repos/$site/git/commits/$head" || fail "$site: could not read commit $head" "$retry"
	tree=$(field .tree.sha)
	api POST "repos/$site/git/trees" "$(jq -nc --arg b "$tree" --arg s "$sha" \
		'{base_tree: $b, tree: [{path: "core", mode: "160000", type: "commit", sha: $s}]}')" ||
		fail "$site: could not create the tree moving core to $tag" "check the App has contents write on $site; $retry"
	newtree=$(field .sha)
	api POST "repos/$site/git/commits" "$(jq -nc --arg m "core $tag" --arg t "$newtree" --arg p "$head" \
		'{message: $m, tree: $t, parents: [$p]}')" ||
		fail "$site: could not create the commit 'core $tag'" "check the App has contents write on $site; $retry"
	commit=$(field .sha)
	api POST "repos/$site/git/refs" "$(jq -nc --arg r "refs/heads/$branch" --arg s "$commit" '{ref: $r, sha: $s}')" ||
		fail "$site: could not create branch $branch" "if $branch is left from a closed pull request, delete it; $retry"

	body="Moves \`core\` to \`$tag\` (\`$sha\`) from \`$pinned\`.

- Release: ${notes:-$SERVER/$REPO/compare/$pinned...$tag}
- Before merging, read $SERVER/$REPO/blob/$tag/docs/upgrading.md for every release between the current pin and \`$tag\`.

Merging deploys dev; production moves only when a maintainer promotes the commit."
	api POST "repos/$site/pulls" "$(jq -nc --arg t "core $tag" --arg h "$branch" --arg b "$default" --arg body "$body" \
		'{title: $t, head: $h, base: $b, body: $body}')" ||
		fail "$site: could not open the pull request from $branch" "open it by hand from $branch into $default, titled 'core $tag'"
	say "$site: opened $(field .html_url)"
}

# git's own parser reads .gitmodules, because a hand-rolled one misses
# spellings (quoting, case, continuation lines) that git accepts.
core_url() {
	local f name
	f=$(mktemp) || exit 1
	printf '%s\n' "$1" >"$f"
	name=$(git config --file "$f" --get-regexp '^submodule\..*\.path$' 2>/dev/null |
		awk '$2 == "core" { sub(/^submodule\./, "", $1); sub(/\.path$/, "", $1); print $1; exit }')
	[[ -n $name ]] && git config --file "$f" --get "submodule.$name.url" 2>/dev/null
	rm -f "$f"
}

# GitHub treats owner and name case-insensitively, and a site may clone over
# https or ssh; a relative URL names no repository and is refused.
names_repo() {
	local url=${1%/} want
	url=${url%.git}
	url=$(tr '[:upper:]' '[:lower:]' <<<"$url")
	want=$(tr '[:upper:]' '[:lower:]' <<<"${SERVER#*://}/$REPO")
	case $url in
	"https://$want" | "ssh://git@$want" | "git@${want/\//:}") return 0 ;;
	esac
	return 1
}

(($# == 2)) || usage
case $1 in
prepare) cmd_prepare "$2" ;;
tag) cmd_tag "$2" ;;
pin) cmd_pin "$2" ;;
*) usage ;;
esac
