# Releasing

How a core version is tagged, and how a site's repository moves onto it. [Upgrading](upgrading.md) says what a version number promises; this page is the procedure that keeps the promise checkable.

## Tags

A release is a tag named `v{major}.{minor}.{patch}`: `v0.1.0`, `v0.2.0`, `v1.0.0`. Nothing else is a release. A site repository's CI and `deploy/deploy.sh` both refuse a pin on any other commit, and the upgrade job in `.github/workflows/ci.yml` skips past `v1.2.0-rc1` or `release-3` to the newest tag in that form.

**A tag is never moved and never deleted once pushed.** A site's pin, its deploy and the upgrade job all trust that a tag names one commit for good, and a host that already fetched it keeps the old commit under the same name with no error. A release with a mistake in it is followed by the next patch release, never repaired under its own tag.

Pick the number from what the release changes, using the [release kinds](upgrading.md#release-kinds) table: a patch fixes behavior to match the docs, a minor adds, a major renames or removes and lists each break in its notes.

## Tagging a release

The commit a tag names carries a copy of the default skin as that release ships it, at `src/lib/skin/released/{tag}.yaml`. The gate loads every file there against the current schema, so the next release is tested against this one's skin, and a change that would break a site still on this release fails by name (`src/lib/skin/released/README.md`).

From a clean `main` whose CI passed:

```bash
tag=v0.2.0
cp skin/default/skin.yaml "src/lib/skin/released/$tag.yaml"
git add "src/lib/skin/released/$tag.yaml"
git commit --message "release $tag"
git tag --annotate "$tag" --message "$tag"
git push origin main "$tag"
```

The copy and the tag go on the same commit. It lands through a pull request from a release branch, because `main`'s rulesets accept no direct push, and the tag goes on the commit that reached `main`. Check the result before announcing it:

```bash
git diff --exit-code "$tag:skin/default/skin.yaml" "$tag:src/lib/skin/released/$tag.yaml"
```

Then write the release notes on GitHub from the tag. A major release's notes list every break and what replaces it.

`v0.1.0` is the exception to the order above: core's repository starts from a single commit of an exported tree, and that commit is the one tagged. Its `src/lib/skin/released/v0.1.0.yaml` is therefore committed before the export, and the tag goes on the one commit after creation.

## Moving a site's pin

A site's repository holds core as a submodule at `core`, always on a release tag. Moving to a newer release is a commit in that repository, reviewed like any other:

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

The promotion moves production forward only; `deploy.sh` refuses a `--ref` behind the checkout. To go back, run `deploy/deploy.sh --rollback` on the production host as its account, as [`deploy/deploy.sh`](deployment.md#deploydeploysh) describes. [Skin repository](skin-repository.md#ci-workflow) covers the workflow, its secrets, and what GitHub's free plan does not enforce around it.
