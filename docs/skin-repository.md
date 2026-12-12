# Skin repository

A community that runs this platform keeps its own site in a repository of its own: the skin at the root, its deploy files and runbook beside it, and core pinned as a git submodule at `core` on a release tag. This page covers creating that repository from the starter files core ships, what its two workflows do, the GitHub settings they depend on, and what GitHub's free plan leaves unenforced. [Deployment](deployment.md#pinned-layout) covers the host side of the same layout.

## Layout

```text
skin.yaml  theme.css  copy/  static/      the skin, the four entries the image takes
deploy/                                   the site's vhosts, units and env template
RUNBOOK.md                                the site's values and procedures
MAINTAINERS                               logins that may approve pull requests
LICENSE                                   the license of the site's own files
.github/workflows/ci.yml                  validate, build, test, deploy
.github/workflows/guardrail.yml           the review requirement
.github/guardrail/guardrail.mjs           the guardrail's decision
.github/pull_request_template.md
.github/dependabot.yml                    weekly action and core updates
.gitmodules  core/                        core, pinned at a vX.Y.Z tag
```

The starter files are kept in `skin-repository/` of the tree being split, laid out as they sit at the skin repository's root, and the split moves them out of core. From then on the skin repository's copies are the ones to edit. Core's tests for them stay in core and skip when the files are absent; the skin repository's CI puts its `.github` back at `core/skin-repository/` before running core's tests, so every change to the guardrail or the workflows is tested against those tests.

## Creating one

From a checkout that still holds a community skin under `skin/<id>`, `scripts/split-export.sh` writes both trees from one commit:

```bash
pnpm install
scripts/split-export.sh --init --author 'Your Name <you@example.org>' --date 2026-11-19T12:00:00Z /tmp/split
# HEAD; or name a commit after the target
```

`/tmp/split/core` is every tracked file except `skin/<id>` and `skin-repository/`; core leaves out any guardrail workflow or script, because branch protection enforces its reviews. `/tmp/split/skin` is the contents of `skin/<id>` at its root plus the starter files. Both come from `git archive` of the commit, so nothing untracked, ignored or uncommitted reaches either, and two runs on one commit write identical trees. The target must not exist or must be empty, and a `.git` in it is refused by name. Before it reports success, the script runs the commit's own `scripts/check-neutral.ts` over the core tree; on any hit it prints them, removes both trees and exits 1.

**`--init` makes each tree a new repository with exactly one commit and no remote**, so pushing it cannot publish the history of the repository it was split from: every earlier state of the code, the docs and the fixtures stays where it was. The commit's author and committer are both `--author`, its dates both `--date`, and git runs without your global or system configuration, so no hook, commit template or signing setup reaches it, and two runs on one commit produce the same commit ids. Both values are required.

It then scans both repositories with [`gitleaks`](https://github.com/gitleaks/gitleaks) at the version the script pins (`GITLEAKS_VERSION` at its top, 8.30.1), and refuses to start without that version on `PATH`, naming it. The scan uses `gitleaks`' default rules and ignores the tree's own `.gitleaks.toml`, `.gitleaksignore` and `gitleaks:allow` comments, so a file committed in the tree has no effect on the scan of it. On any finding it prints each one with the secret redacted, removes both trees and exits 1. A test fixture that has to look like a credential is spelled in parts, as `src/lib/server/redact-fixture.ts` does, so no credential-shaped literal appears in the file.

Then publish the two repositories. Core first, because the skin pins a tag of it:

```bash
cd /tmp/split/core
git tag --annotate v0.1.0 --message v0.1.0
git remote add origin git@github.com:<owner>/<core>.git
git push origin main v0.1.0

cd /tmp/split/skin
git submodule add https://github.com/<owner>/<core>.git core
git -C core checkout v0.1.0
echo https://github.com/<owner>/<core>.git > deploy/core-url
git add -A && git commit --message 'site on core v0.1.0'
git remote add origin git@github.com:<owner>/<site>.git
git push origin main
```

The skin's second commit is the one that adds the pin and `deploy/core-url`, which holds the URL passed to `git submodule add`; without it the `check` job refuses every run. [Releasing](releasing.md) covers tagging later versions and moving the pin. The submodule URL is HTTPS so CI fetches it with the workflow's own token; a host with a deploy key overrides it locally with `git config submodule.core.url`, as [the pinned layout](deployment.md#pinned-layout) shows. Put at least one login in `MAINTAINERS` before the first push: with the file empty, every pull request fails the guardrail.

## CI workflow

`.github/workflows/ci.yml` answers three events, and each reaches a fixed set of jobs:

| Event                         | Jobs                  | Deploys                           |
| ----------------------------- | --------------------- | --------------------------------- |
| `pull_request`                | `check`               | nothing                           |
| `push` to `main` (a merge)    | `check`, `dev`        | dev, at that commit               |
| `workflow_dispatch` on `main` | `check`, `production` | production, at the `commit` input |

The `check` job runs a pull request's code, so it holds a read-only token (`permissions: contents: read`) and references no secret. It:

1. Checks out with submodules, with the workflow's own token. Core is public, so that token fetches it. On a dispatch it checks out the commit being promoted rather than the tip of `main`.
2. Fails unless `.gitmodules` names, for the one submodule at `core`, the URL in `deploy/core-url`, and the submodule's commit is a `v{major}.{minor}.{patch}` tag read from that URL, the same rule `core/deploy/deploy.sh` enforces on the host. A commit between tags, or one tagged only `v1.2.0-rc1`, is refused with the command that moves the pin. On a pull request, `deploy/core-url` is read from the base branch, so a pull request that points `core` at a fork and rewrites the file to match is still refused: a fork's tags never satisfy the check.
3. Installs core's dependencies and validates the skin with `core/scripts/check-skin.ts`, which copies out the four entries the image takes and runs core's skin loader on them. It prints the skin's `id`, or every refusal naming the file and key.
4. Builds the image from core with the repository root as the `skin` build context.
5. Copies the skin, `RUNBOOK.md`, `deploy/` and `MAINTAINERS` into `core/skin/<id>` and `.github` into `core/skin-repository/`, stages them in the runner's copy of core, runs `svelte-kit sync`, and runs core's `pnpm test`. Core's tests were written beside one community skin and the starter files at those paths, and some read the tracked file list, so this reproduces the layout they expect, and core's guardrail tests run on this repository's guardrail. Nothing is committed or pushed.

`deploy/core-url` holds core's repository URL on one line, `https://github.com/<owner>/<core>.git`. It sits under `deploy/`, so the guardrail flags any change to it for a maintainer's review.

A newer run of the same event on the same branch cancels an older run's `check` job only. The cancellation is set on that job rather than on the workflow, because a workflow-level group would cancel the older run's deploy too.

**Dev.** The `dev` job runs after `check` on a push to `main` only, and never cancels a deploy in flight: dev deploys share one group with cancellation off, so a later one waits. It deploys through `core/deploy/ci-deploy.sh` with four secrets: `DEV_DEPLOY_SSH_KEY`, `DEV_DEPLOY_HOST`, `DEV_DEPLOY_KNOWN_HOSTS` and the optional `DEV_DEPLOY_USER` (default `deploy`). With any of the first three unset the job fails, because a green deploy that deployed nothing hides a site running behind `main`. A repository that deploys nowhere sets the repository variable `DEPLOY_DISABLED` to `true`, and the job then succeeds with a notice. It sends no command: the dev key's `authorized_keys` line forces `<checkout>/core/deploy/forced-command.sh dev`, which refuses any command and runs `deploy.sh --yes`, so dev always deploys `origin/main`.

**Production.** The `production` job runs only on a `workflow_dispatch` of this workflow on `main`, with a required `commit` input. GitHub lets only an account with Write on the repository start a dispatch, so only a maintainer can promote. Before it writes the key, the job refuses unless:

- `commit` is a full SHA: 40 lowercase hex characters.
- The commit is on `origin/main`.
- `check` passed on it, in this run: the dispatch's `check` job checks out that commit, and `production` needs it.
- Dev's `/healthz`, at the origin in the repository variable `DEV_URL` (for example `https://dev.example.org`), answers `ok <commit>`, so dev is running that same commit.

**Rollback.** The dispatch also takes a boolean `rollback` input (default `false`). With it, the gate still requires a full SHA on `origin/main` and `check` passing on it, but in place of dev's `/healthz` it requires an earlier dispatch of this workflow on `main`, titled `Promote <commit>` or `Roll back <commit>`, whose `production` job succeeded, among the newest 100 dispatches. The gate reads every dispatch and judges each by its `production` job: GitHub's `status=success` filter has left out runs that concluded success. Dev is not asked, because it runs the newer commit production is leaving. The job reads that history with the workflow's own token, so the `production` job holds `actions: read` beside `contents: read`. The deploy then sends `rollback <commit>`, and the host refuses it unless `<commit>` is the commit its last deploy replaced, so a rollback steps back one deploy at most. Like `deploy.sh --rollback`, it returns the code and not the schema.

It then connects with `PROD_DEPLOY_SSH_KEY`, `PROD_DEPLOY_HOST`, `PROD_DEPLOY_KNOWN_HOSTS` and the optional `PROD_DEPLOY_USER` (default `deploy`), the first three required, and sends the commit as the whole SSH command, or `rollback <commit>` for a rollback. The production key's `authorized_keys` line forces `<checkout>/core/deploy/forced-command.sh production`, which takes 40 lowercase hex characters from `SSH_ORIGINAL_COMMAND`, refuses anything else, and runs `deploy.sh --yes --ref <sha>`. `deploy.sh` still refuses a commit not reachable from `origin/main`, so a leaked production key can redeploy an older merged commit and nothing more. Production deploys share their own group with cancellation off. [Releasing](releasing.md#promoting-to-production) gives the steps.

Every change, a core release pin included, reaches `main` as a pull request; a push to `main` deploys dev and only a dispatch deploys production.

## Guardrail workflow

`.github/workflows/guardrail.yml` runs on `pull_request` (opened, synchronize, reopened, edited, ready for review) and `pull_request_review` (submitted, edited, dismissed). It checks out the base branch, not the pull request, and runs `.github/guardrail/guardrail.mjs`, which reads the pull request through the API with a read-only token and fails the check unless one of these holds:

- The author is a login in `MAINTAINERS`.
- A login in `MAINTAINERS` has an approving review on the pull request's current head commit. An approval of an earlier commit does not count, and a later request for changes or a dismissal withdraws one.

A maintainer's own pull request passes without review: a maintainer can push to `main` directly, so a second approval on their pull request would protect nothing, and a site with one maintainer could never merge. Add a second login to `MAINTAINERS` and review each other by habit if you want two sets of eyes; the guardrail does not enforce it. The failure names any protected path the change touches, so the reviewer knows to read those first: anything under `deploy/` or `.github/`, `.gitmodules`, `MAINTAINERS`, and every submodule path `.gitmodules` declares, which is the `core` pin. A rename counts at both its old and new path.

`MAINTAINERS` holds one GitHub login per line; `#` starts a comment and a leading `@` is optional. The guardrail reads it, and `.gitmodules`, from the base branch, so a pull request that adds its author to `MAINTAINERS` is still judged by the list on `main`. A missing or empty file fails every pull request.

A pull request listing more files than GitHub's files endpoint returns (3,000) fails, because a protected path past that point would go unseen.

## Organization settings

The workflows assume the organization and the repository are set up this way. Check each when the repository is created, and again whenever someone joins or leaves the maintainers; none of them is visible from the repository's files. Each setting names the command that reads it back, with `<org>` the organization, `<core>` core's repository and `<site>` this one. Every one of them is free for a public repository.

- **Two-factor authentication is required** for every member and outside collaborator (organization settings, Authentication security). Anyone holding Write on `main` can deploy dev and promote to production, so one phished password is otherwise enough. `gh api orgs/<org> --jq .two_factor_requirement_enabled` prints `true`.
- **The workflow token is read-only by default, and a workflow cannot approve a pull request** (organization settings, Actions, Workflow permissions). A workflow that needs more asks for it in its own `permissions:` block, as every workflow here does. `gh api orgs/<org>/actions/permissions/workflow` prints `"default_workflow_permissions": "read"` and `"can_approve_pull_request_reviews": false`.
- **A fork's pull request waits for approval before its workflows run, for every external contributor** (organization settings, Actions, "Approval for running fork pull request workflows from contributors"), so a stranger's first pull request cannot spend runner minutes or probe the runner unseen. This policy governs forks of public repositories, and core's repository settings can override it with a weaker one (repository settings, Actions, the same heading), so read both levels. `gh api orgs/<org>/actions/permissions/fork-pr-contributor-approval` prints `"approval_policy": "all_external_contributors"`.
  `gh api repos/<org>/<core>/actions/permissions/fork-pr-contributor-approval` prints `"approval_policy": "all_external_contributors"`.
- **Only GitHub's own actions and the third-party actions the workflows name may run, each pinned to a full commit SHA** (organization settings, Actions, Policies), with "Allow actions created by GitHub" on and "Allow Marketplace actions by verified creators" off; that switch is independent of the pattern list and, left on, admits every verified publisher's actions. The third-party list is `pnpm/action-setup@*`; any other `uses:` fails before its job starts. The pattern names the action and not its SHA, and "Require actions to be pinned to a full-length commit SHA" does the pinning, because a pattern holding the SHA would refuse every Dependabot bump until someone edited the policy. `gh api orgs/<org>/actions/permissions` prints `"allowed_actions": "selected"` and `"sha_pinning_required": true`; `gh api orgs/<org>/actions/permissions/selected-actions` prints `"github_owned_allowed": true`, `"verified_allowed": false` and `"patterns_allowed": ["pnpm/action-setup@*"]`. A workflow that adds a third-party action needs its pattern added here first.
- **No workflow runs on `pull_request_target` or `workflow_run`.** Both run in the base repository's context, with its secrets and a token that can write to it, so a checkout of the pull request's head under either runs a stranger's code with them. Core's `src/e58-public-repo-safeguards.test.ts` fails on either trigger in core's workflows or in this repository's, which the CI workflow stages into core before running its tests. `grep -rnE 'pull_request_target|workflow_run' .github/workflows` prints nothing.
- **Members hold Read and contribute from forks.** Only maintainers get Write. On a private repository that makes `main` writable by maintainers alone, which is the only thing standing in for branch protection, and it keeps pull requests on forks, where a workflow never sees the deploy secrets. `gh api orgs/<org> --jq .default_repository_permission` prints `read`, and `gh api repos/<org>/<site>/collaborators --paginate --jq '.[] | [.login, .role_name] | @tsv'` lists every login with access: `write`, `maintain` or `admin` only beside the logins in `MAINTAINERS`, and `read` beside everyone else.
- **Forking of private repositories is allowed** at both levels, or members with Read cannot open a pull request at all: in the organization's member privileges, and on this repository (repository settings, General, Features, "Allow forking"). The organization permission only lets a repository allow forks; a repository with its own switch off still has no Fork button, so neither read-back stands in for the other. `gh api orgs/<org> --jq .members_can_fork_private_repositories` prints `true`.
  `gh api repos/<org>/<site> --jq .allow_forking` prints `true`.
- **Dependabot alerts are on for this repository** (repository settings, Advanced Security), so a vulnerable action or a core pin with a published advisory shows up here. `.github/dependabot.yml` asks for weekly version updates to the actions and the `core` submodule. The submodule update proposes core's newest commit rather than its newest release, which the `check` job refuses; close it and move the pin to a tag as [Releasing](releasing.md) says. `gh api repos/<org>/<site>/vulnerability-alerts` exits 0 with no output when alerts are on, and fails with `404` when they are off.
- **Workflows run on pull requests from forks** (organization settings, Actions, and repository settings, Actions, "Run workflows from fork pull requests"). Without it the guardrail never runs on a member's pull request and shows no status. Leave "Send write tokens to workflows from fork pull requests" and "Send secrets and variables to workflows from fork pull requests" off, and "Require approval for fork pull request workflows" on: the public-fork contributor approval above does not apply to a private repository, so without this switch a collaborator holding only Read runs a fork's workflows unapproved. The organization setting only lets a private repository turn this on, and the repository can still turn approval off, so read both levels. `gh api orgs/<org>/actions/permissions/fork-pr-workflows-private-repos` prints `"run_workflows_from_fork_pull_requests": true`, `"send_write_tokens_to_workflows": false`, `"send_secrets_and_variables": false` and `"require_approval_for_fork_pr_workflows": true`.
  `gh api repos/<org>/<site>/actions/permissions/fork-pr-workflows-private-repos` prints `"run_workflows_from_fork_pull_requests": true`, `"send_write_tokens_to_workflows": false`, `"send_secrets_and_variables": false` and `"require_approval_for_fork_pr_workflows": true`.
- **The eight `*_DEPLOY_*` secrets**, set on this repository only: `DEV_DEPLOY_SSH_KEY`, `DEV_DEPLOY_HOST`, `DEV_DEPLOY_KNOWN_HOSTS` and `DEV_DEPLOY_USER` for dev, and the same four with `PROD_` for production. Each environment has its own key and its own account on the host, so the dev key reaches nothing in production. `gh secret list --repo <org>/<site>` lists the eight and none of the older `DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_USER` or core read token; remove any of those with `gh secret delete`.
- **The repository variable `DEV_URL`**, dev's origin, which the production job reads `/healthz` from. `gh variable get DEV_URL --repo <org>/<site>` prints it.

## What the free plan does not enforce

GitHub Free gives a private repository no branch protection, no required status checks and no CODEOWNERS enforcement. So:

- **The guardrail is a status, not a gate.** A red check does not stop the merge button. Whoever holds Write can merge over it, push to `main` directly, or force-push. The guardrail tells a maintainer a merge is not reviewed; the access settings above are what keep non-maintainers from merging.
- **A pull request can edit the guardrail workflow.** On `pull_request`, GitHub runs the workflow file from the pull request's merge commit, so a change to `guardrail.yml` can make its own check pass. Checking out the base branch protects the script and `MAINTAINERS`, not the workflow file. `.github/` is a protected path for this reason: such a pull request still needs another maintainer's approval, and the maintainer reviewing it should read that file's diff first.
- **Each event leaves its own check.** A run from `pull_request_review` does not replace the failing run from `pull_request` on the same commit; the newest `Guardrail` run is the verdict.
- **CODEOWNERS** would only request reviewers. `MAINTAINERS` replaces it here.
- **Nothing reviews a promotion.** Free gives a private repository no environments with required reviewers, so the production job has no approval step. Whoever holds Write can dispatch it, and its checks prove only that the commit is on `main`, passed `check` and runs on dev. On Free the Write list is the only thing that stops an unreviewed promotion, as it is the only thing that stops an unreviewed commit reaching `main` and so dev. A maintainer can also dispatch from a branch whose copy of `ci.yml` drops those checks: the production job refuses a dispatch on any ref but `main`, but that refusal lives in the file the branch can edit. Keep the collaborator list to the logins in `MAINTAINERS`.

When the repository moves to a plan with branch protection, make `Guardrail / maintainer-approval` and `CI / check` required checks on `main`, give the production job an environment with required reviewers, and keep the workflow; it then becomes the gate this page says it is not.

## Core's own repository

Core is public, so the free plan gives it rulesets, and those enforce its reviews instead of the guardrail. The export leaves the guardrail out of core. Two rulesets cover `main`, split so that a maintainer can skip review without skipping CI:

- **`main: review`** requires a pull request with one approval from a code owner. `.github/CODEOWNERS` assigns every path to the maintainers (`* @mankins @ravinald`), and one approval from either is enough: GitHub asks for any one owner on a line, never all of them. `MAINTAINERS` lists the same logins for people reading the repository. The repository's admin role, which the maintainers hold, may bypass this ruleset from a pull request only, so a maintainer merges their own pull request without another review, the rule the guardrail applied before. GitHub never counts an author's approval of their own pull request, which is why this is a bypass and not an approval.
- **`main: checks`** requires every job in `.github/workflows/ci.yml` to pass: `changes`, `check`, `test (1)`, `test (2)`, `test (3)`, `upgrade`, `build`, `deploy` and `backup`. Nobody may bypass it. A path-scoped job skipped on a pull request reports as skipped, which satisfies a required check, so requiring all of them costs a pull request nothing and holds one that touches `deploy/` to the `deploy` tests. Requiring only `check` would let a pull request with failing tests merge, since the tests run in the `test` jobs.

A release reaches core as a pull request from a release branch, like any other change: no push to `main` can satisfy `main: checks`, because the checks run on a pull request.

A job renamed or added in `ci.yml` has to be renamed or added in `main: checks` too: a required check that no job reports stays pending, and blocks every merge. `gh api repos/<org>/<core>/rulesets` lists the rulesets with their ids, and `gh api repos/<org>/<core>/rulesets/<id>` prints one's rules and bypass list. Every ruleset on this page must print `"enforcement": "active"`: a disabled or evaluate-only ruleset returns the same rules and bypass list and blocks nothing.

Two more rulesets cover release tags, because a site's CI accepts any commit a `v*` tag names as a release:

- **`tags: create`** targets tags matching `refs/tags/v*` with the "Restrict creations" rule, and lets the repository admin role and the shipyard App bypass it. Set its enforcement to Active and leave its exclusion list empty: an excluded ref escapes the ruleset even when it matches the include pattern. Only a maintainer or the [release workflow](releasing.md#the-release-workflow), which tags a merged release pull request, can tag, so a writer cannot tag an unreviewed commit and have a site's "pinned to a release tag" check pass on it. `gh api repos/<org>/<core>/rulesets/<id>` prints `"target": "tag"`, `"enforcement": "active"`, `"conditions": {"ref_name": {"include": ["refs/tags/v*"], "exclude": []}}`, a rule of type `creation`, and two bypass actors: `"actor_type": "RepositoryRole"` with `"actor_id": 5` (admin), and `"actor_type": "Integration"` with the App's ID as `actor_id`.
- **`tags: fixed`** targets the same tags with "Restrict updates" and "Restrict deletions", and nobody may bypass it, admins included. Set its enforcement to Active and leave its exclusion list empty. A published tag never moves, which [Releasing](releasing.md) promises. `gh api repos/<org>/<core>/rulesets/<id>` prints `"target": "tag"`, `"enforcement": "active"`, `"conditions": {"ref_name": {"include": ["refs/tags/v*"], "exclude": []}}`, rules of type `update` and `deletion`, and `"bypass_actors": []`.

Core's security settings, all free on a public repository:

- **Secret scanning with push protection**, so a push carrying a recognized credential is refused before it is public. `gh api repos/<org>/<core> --jq .security_and_analysis` prints `secret_scanning` and `secret_scanning_push_protection` as `"enabled"`.
- **Dependabot alerts and security updates.** `gh api repos/<org>/<core>/vulnerability-alerts` exits 0 with no output when alerts are on, and fails with `404` when they are off. `gh api repos/<org>/<core>/automated-security-fixes` prints `"enabled": true` and `"paused": false`. `.github/dependabot.yml` adds weekly version updates for `npm` and `github-actions`, with every minor and patch bump of an ecosystem in one pull request.
- **CodeQL default setup** for JavaScript and TypeScript and for Actions. `gh api repos/<org>/<core>/code-scanning/default-setup -H 'X-GitHub-Api-Version: 2026-03-10'` prints `"state": "configured"` and `"languages"` holding `"javascript-typescript"` and `"actions"`; the header matters, because `javascript-typescript` replaced `javascript` and `typescript` in API version `2026-03-10` and `gh api` otherwise selects `2022-11-28`.
- **Private vulnerability reporting**, which `SECURITY.md` sends reporters to. `gh api repos/<org>/<core>/private-vulnerability-reporting` prints `"enabled": true`.
