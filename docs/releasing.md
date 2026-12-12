# Releasing

How a core version is tagged, and how a site's repository moves onto it. [Upgrading](upgrading.md) says what a version number promises; this page is the procedure that keeps the promise checkable.

## Tags

A release is a tag named `v{major}.{minor}.{patch}`: `v0.1.0`, `v0.2.0`, `v1.0.0`. Nothing else is a release. A site repository's CI and `deploy/deploy.sh` both refuse a pin on any other commit, and the upgrade job in `.github/workflows/ci.yml` skips past `v1.2.0-rc1` or `release-3` to the newest tag in that form.

**A tag is never moved and never deleted once pushed.** A site's pin, its deploy and the upgrade job all trust that a tag names one commit for good, and a host that already fetched it keeps the old commit under the same name with no error. A release with a mistake in it is followed by the next patch release, never repaired under its own tag.

Pick the number from what the release changes, using the [release kinds](upgrading.md#release-kinds) table: a patch fixes behavior to match the docs, a minor adds, a major renames or removes and lists each break in its notes.

## Tagging a release

The commit a tag names carries a copy of the default skin as that release ships it, at `src/lib/skin/released/{tag}.yaml`. The gate loads every file there against the current schema, so the next release is tested against this one's skin, and a change that would break a site still on this release fails by name (`src/lib/skin/released/README.md`).

`v0.1.1` through `v0.1.14` shipped without that copy.
It was a manual step and it was skipped, so `src/lib/skin/released/` holds only `v0.1.0.yaml` and no release since has been tested against the previous release's skin.
The first release cut through the release workflow is the first to carry it again.

### The release workflow

`.github/workflows/release.yml` runs the procedure, and `scripts/release.sh` holds its logic.
Every write it makes is the shipyard App's, so a maintainer approves its pull requests like anyone else's and nothing needs `--admin`.
It never pushes to `main`, never merges a pull request, and never moves or deletes a tag.
A dispatched run is titled `Release {tag}` and a run from a closed pull request `Release PR #{number}`, because GitHub's run API does not return a dispatch's inputs and shipyard reads the tag from the title.

From a `main` whose CI passed:

1. Dispatch the workflow with the tag:

   ```bash
   gh workflow run release.yml -f tag=v0.2.0
   ```

   It refuses a tag that already exists or is not above the newest release by version order.
   Otherwise it opens the pull request `release v0.2.0` from `release/v0.2.0`, whose one commit adds `src/lib/skin/released/v0.2.0.yaml` holding the bytes of `skin/default/skin.yaml` at `main`'s head.
   Dispatching again while that pull request is open reports it and writes nothing.
   A `release/v0.2.0` branch left from an abandoned release, with no pull request open, makes the run fail: delete the branch, then dispatch again.

2. Approve and merge the release pull request.
   The merge runs the workflow again: it refuses unless the merge commit's copy matches `skin/default/skin.yaml` and the tag is new, then creates the annotated tag on the merge commit.
3. The same run opens the pull request `core v0.2.0` in each site repository named in `SITE_REPOS`, from a branch `core-v0.2.0` whose one commit moves only the `core` submodule to the tag.
   It refuses a site whose `.gitmodules` points `core` at any other repository, and skips a site already on the tag or with `core-v0.2.0` already open.
   A site that fails does not stop the others; the run fails and names each one.
4. Write the release notes on GitHub from the tag.
   A major release's notes list every break and what replaces it.
5. In each site repository, read [upgrading](upgrading.md) for every release between the old pin and the new one, then approve and merge the pin pull request.
   The merge deploys dev.
6. Promote each site as [Promoting to production](#promoting-to-production) says.

A site that failed in step 3 gets its pin once the cause is fixed, with a token that can write to it:

```bash
GH_TOKEN=<token> GITHUB_REPOSITORY=<org>/core SITE_REPOS=<org>/<site> scripts/release.sh pin v0.2.0
```

Re-running the workflow run does not help there: the tag now exists, and the run refuses to tag it again.

### Setting up the workflow

The workflow needs three things on this repository, and none of them is a tracked file, so core names no site.

- **The shipyard App**, which `shipyard` also uses.
  It needs Contents: write and Pull requests: write, and is installed on this repository and each site repository, on those only.
  Each repository's rulesets must let it create `release/v*` and `core-v*` branches and `v*` tags; it needs no bypass for `main`.
- **The secrets `SHIPYARD_APP_ID` and `SHIPYARD_APP_KEY`**: the App's numeric ID and a private key it issued.
  A run with either missing fails naming both.
- **The repository variable `SITE_REPOS`**: each site repository as `owner/name`, separated by spaces.
  Every site must belong to the same owner as this repository, because the workflow mints the App's token for that owner alone; a site elsewhere fails its pin.
  Empty or unset, a release is tagged and no pin pull request is opened.

### Releasing by hand

When the App is unavailable, the same procedure runs by hand. From a clean `main` whose CI passed:

```bash
tag=v0.2.0
git switch --create "release/$tag"
cp skin/default/skin.yaml "src/lib/skin/released/$tag.yaml"
git add "src/lib/skin/released/$tag.yaml"
git commit --message "release $tag"
git push origin "release/$tag"
gh pr create --base main --title "release $tag" --body "Releases $tag."
```

The copy and the tag go on the same commit. It lands through that pull request, because `main`'s rulesets accept no direct push, and the tag goes on the commit that reached `main`. Once it merges, tag the merge commit and check the copy before pushing the tag.
The commands run as one statement, so a failed pull, a tag that already exists locally, or a copy that differs stops it before `git push`; a tag that fails the check is deleted locally, never pushed:

```bash
git switch main && git pull && git tag --annotate "$tag" --message "$tag" &&
  if git diff --exit-code "${tag}:skin/default/skin.yaml" "${tag}:src/lib/skin/released/$tag.yaml"; then
    git push origin "$tag"
  else
    git tag --delete "$tag" && echo "$tag: the skin copy differs; tag deleted locally, not pushed" >&2 && false
  fi
```

When it stops, fix the cause (for the copy, through a pull request into `main`) and run the commands again; the tag never left your machine.

`v0.1.0` is the exception to the order above: core's repository starts from a single commit of an exported tree, and that commit is the one tagged. Its `src/lib/skin/released/v0.1.0.yaml` is therefore committed before the export, and the tag goes on the one commit after creation.

## Moving a site's pin

A site's repository holds core as a submodule at `core`, always on a release tag. Moving to a newer release is a commit in that repository, reviewed like any other. The release workflow opens it; by hand, it is:

```bash
cd core && git fetch --tags && git checkout v0.2.0 && cd ..
git add core
git commit --message 'core v0.2.0'
```

Make that commit on a branch and open it as a pull request; a push to `main` deploys dev, so nothing goes there unreviewed. Read [upgrading](upgrading.md) for every release between the old pin and the new one before merging it. The guardrail treats the pin as a protected path, so the pull request needs a maintainer's approval. The site's CI refuses a pin that is not on a tag, or a `.gitmodules` that names any repository but the one in `deploy/core-url`. The merge deploys dev; production moves only when a maintainer promotes the commit, as the next section says. [The pinned layout](deployment.md#pinned-layout) covers what `deploy/deploy.sh` does with the pin on the host.

## Promoting to production

Production runs only a commit a maintainer promotes after dev has run it. Every merge to the site's `main` deploys dev; production waits.

1. Let the merge's `CI` run finish and its `dev` job deploy. Find the commit dev runs:

   ```bash
   curl -fsS https://dev.example.org/healthz
   # ok 4f1c2e9d0b7a6c5e3d2f1a0b9c8d7e6f5a4b3c2d
   ```

2. Check dev by hand: sign in, open the pages the change touched, and read [upgrading](upgrading.md) once more if the merge moved the core pin.
3. Promote that commit. Dispatching the workflow needs Write on the site repository:

   ```bash
   gh workflow run ci.yml --repo <org>/<site> --ref main -f commit=4f1c2e9d0b7a6c5e3d2f1a0b9c8d7e6f5a4b3c2d
   gh run watch --repo <org>/<site> "$(gh run list --repo <org>/<site> --workflow ci.yml --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')"
   ```

   The run checks the commit out and runs `check` on it, then the `production` job refuses unless the input is a full SHA on `origin/main` and dev's `/healthz` still reports it. A merge that lands on dev while you check it changes what dev reports, and the promotion is refused: check the newer commit and promote that. The job then connects with the production key, whose forced command passes the SHA to `deploy.sh --yes --ref`, and the host refuses it again unless it is reachable from `origin/main`.

4. Confirm production: `curl -fsS https://www.example.org/healthz` prints `ok` and the same SHA.

The promotion moves production forward only; `deploy.sh` refuses a `--ref` behind the checkout. To go back one deploy, dispatch the same workflow with `-f rollback=true -f commit=<the commit production ran before>`; the host refuses any commit but the one its last deploy replaced. To go back further, or when CI is unavailable, run `deploy/deploy.sh --rollback` on the production host as its account, as [`deploy/deploy.sh`](deployment.md#deploydeploysh) describes. Neither rolls back the schema. [Skin repository](skin-repository.md#ci-workflow) covers the workflow, its secrets, and what GitHub's free plan does not enforce around it.
