# Security policy

## Reporting a vulnerability

Report it privately, through this repository's **Security** tab: choose **Report a vulnerability**, which opens a private advisory only the maintainers can read.
Do not open a public issue or pull request for it.

Say what you found, the release tag or commit you found it in, and the steps that reproduce it.
The maintainers in `MAINTAINERS` read every report, reply in the advisory, and credit you in it unless you ask them not to.

## Scope

In scope is the code this repository ships:

- The application under `src/`, including sign-in, sessions, the admin pages and the JSON endpoints.
- The scripts under `scripts/` and `deploy/`, including what `deploy/deploy.sh` does on a host.
- The workflows under `.github/workflows/`.
- The default skin under `skin/default/`.

Only the newest `v{major}.{minor}.{patch}` tag gets fixes.
A flaw in a dependency belongs to that dependency's maintainers, unless this repository's use of it is what makes it exploitable.

## A site's own deployment

Each community runs its own site from its own repository: its host, its configuration, its secrets, its skin and its members' data.
A problem with one site's deployment, rather than with the code here, goes to that site's maintainers, through the contact the site publishes.
If you cannot tell which it is, report it here and the maintainers will pass it on.
