# Features

What the platform does for a community and its members, one section per surface. Configuration lives in [configuration](configuration.md), storage in [data model](data-model.md), and the skin a community supplies in [skins](skin.md).

## Clean URLs (single-tenant reroute)

The default group is served at clean root URLs (`/`, `/members`, `/admin`, and so on) via a universal `reroute` hook (`src/hooks.ts`) that maps those paths onto the `/group/[slug]/*` route tree without changing the browser URL. The canonical `/group/<slug>/...` URLs also still work. When multiple groups land, delete the hook and restore a real homepage.

## Community documents

`/manifesto`, `/code-of-conduct` and `/privacy` render the skin's `copy/manifesto.md`, `copy/code-of-conduct.md` and `copy/privacy.md`. A skin without one of them gets a 404 at that route and no navigation entry for it. [Skins](skin.md#copy) lists every copy file.

The landing page's footer links each document the skin has, then shows the group name and a "Built on community-core" line linking to the core release the image was built from, or to the repository when the build names no release. A skin removes that line with `site.core_credit: false` (see [Identity keys](skin.md#identity-keys)).

## Development gate

A shared password in front of the whole site, for the period where the deployment is being worked on and should not be publicly browsable. Off unless switched on.

| Variable             | Values                   | Effect                                                       |
| -------------------- | ------------------------ | ------------------------------------------------------------ |
| `SITE_GATE`          | `off` \| `password`      | Unset is `off`. Any other value refuses to start.            |
| `SITE_GATE_PASSWORD` | the passphrase           | Required when `SITE_GATE=password`; absent refuses to start. |
| `SITE_GATE_MAX_AGE`  | seconds, default 2592000 | How long one entry lasts.                                    |

```bash
# on the deploy host, in $LOREM_SECRETS_DIR/.env
SITE_GATE=password
SITE_GATE_PASSWORD=<the passphrase you hand testers>

sudo docker compose --env-file deploy/deploy.env up -d   # read at boot, not at build
```

Removing `SITE_GATE` (or setting it to `off`) and restarting takes the door away again. Both are runtime values, so neither needs a rebuild.

**This is not authentication.** It proves the visitor was told a password by somebody and nothing about who they are. Sign-in, membership and group admin sit behind it unchanged and are still enforced: the gate is a second door in front of the first, not a replacement for it.

**Revoke by rotating.** There is no per-visitor record to delete. The cookie is an HMAC keyed on `SITE_GATE_PASSWORD`, so changing that value invalidates every cookie already handed out and puts every tester back at the door on their next request.

The gate is the fourth handler in `src/hooks.server.ts`, after `securityHeaders`, `expireRetiredCookies` and `originCheck` and above every handler that reads a store, so a gated request costs no Redis or Postgres round-trip. It returns its responses rather than throwing, which is what keeps the header baseline on them; see the note on thrown redirects at the bottom of that file. Guessing is metered at 10 attempts per 15 minutes per client address, through the same counters the sign-in sender uses. A Redis outage removes the cap, not the check.

**Testing it with `curl` needs an `Origin` header.** SvelteKit's own CSRF check runs before `handle`, so a form-encoded POST without one is refused with `403` before the gate ever sees it, which reads like a broken gate:

```bash
curl -X POST -d 'gate-password=…' https://www.example.org/                    # 403, SvelteKit
curl -X POST -d 'gate-password=…' -H 'Origin: https://www.example.org' …      # the gate answers
```

Browsers send `Origin` on every POST, so nobody using one meets this. The gate keeps its own origin check regardless: it is the response built inside the hook that SvelteKit's protection does not cover.

### What the gate does not cover

One path is exempt, matched exactly: `/healthz`, because the healthcheck compiled into the image polls it and would otherwise mark the container unhealthy. `/auth/magic/send` stays gated: it mails whatever address it is given, and a closed site is when it should not be reachable.

Static files are also exempt, and not by choice: `adapter-node` builds its chain as `sequence([serve(client), serve_prerendered(), ssr])`, so `sirv` answers anything under `build/client` before SvelteKit's `handle` hook runs. Measured against a production build with the gate on:

| Request                                    | Result    |
| ------------------------------------------ | --------- |
| `/`, `/members`, any form action, `/api/*` | gate page |
| `/imgs/`, `/_app/immutable/`               | gate page |
| `/_app/immutable/entry/app.<hash>.js`      | 200       |
| `/favicon.svg`, `/robots.txt`              | 200       |
| `/_app/version.json`                       | 200       |

`sirv` does not list directories (the two directory requests fall through to the gated handler), so nothing is enumerable, and the bundle's filenames are content hashes that appear only inside a page the gate refuses to render. What is reachable by guessing a name is branding assets and a build timestamp, and none of it is member data. Closing that gap means putting the gate ahead of `sirv`, which means a wrapper entrypoint in place of `node build/index.js`.

## Auth (magic link)

Self-hosted passwordless sign-in:

- `/login`: enter an email (also the no-JS fallback for the landing-page modal). The wordmark links home and a line under the form links to `/join`, both for the group named in `callbackUrl`. A single-use token (hashed at rest in Redis, 30-minute TTL, rate-limited per email and IP) is mailed over the relay described in [Mail](#mail).
- **Send limits**: every emailed link, sign-in or [address change](#sign-in-email-change), spends three counters per 15-minute window (`sendRateLimited`, `src/lib/server/magic-link.ts`). **5 per address per caller IP** (`magic-rl:e-ip`) stops one caller filling an inbox, and because it is keyed on the caller as well, one caller using it up does not stop anyone else's link to that address. **20 per address across all callers** (`magic-rl:e`) bounds the total mail one inbox can be sent. Only a send both per-caller counters let through spends it, so one caller retrying past its own 5 spends nothing more of it; 20 sends from any mix of at least four callers reach it, and while it holds nobody's link to that address goes out. **20 per caller IP** (`magic-rl:ip`) is shared with passkey sign-in. A refused send looks like a sent one: the member sees the same "check your email" answer, so the page never says whether an address exists, and no mail arrives. They get a link by waiting out the window, at most 15 minutes, or by signing in with a passkey, which spends no per-address counter. Each counter is created with its TTL in one `MULTI` (`INCR` plus `EXPIRE NX`), so a dropped connection cannot leave a counter that never expires. The refusal is logged as `auth.magic.rate-limited` with which counter tripped.
- `/auth/magic`: the emailed link opens a confirmation page. The GET only reads the token; the "Sign in" button POSTs a form action, which is what consumes it and mints a session in **Redis**, carried by the cookie [`SESSION_COOKIE_NAME`](configuration.md#session-cookie-name-session_cookie_name) names. The session subject is `email:<addr>`, which is what member matching, admin resolution, and stars key on. Consuming on POST is what keeps a mail scanner's prefetch, which is an ordinary GET, from burning a member's only way in; the CSRF cover is SvelteKit's origin check on form-content-type POSTs. When the token is missing, expired, or already spent, the same page is a "send me a new link" form rather than a statement, so every dead end has an exit.
- **Session lifetime**: 24 hours, absolute, from the moment the link is confirmed. Nothing renews it: a member signing in on Monday morning is signed out on Tuesday morning whether they were active or not. Three things carry the limit and only the last is enforced here: the Redis key's TTL (`SESSION_TTL`), the cookie's `Expires`, and an `expiresAt` deadline stamped into the session itself, which `getSession` evicts on (`src/lib/server/session-lifetime.ts`). The stamp is what makes the timeout the server's: a Redis key that loses its TTL, or a client that keeps presenting an expired cookie, would otherwise stay signed in with nothing able to notice. A request whose session is gone gets the cookie cleared, so a spent credential stops riding along on every later request.
- `/logout`: clears the session. **POST only.** A GET sign-out is reachable by any page that can put a top-level navigation in front of the browser, so every sign-out control in the tree is a form (`src/lib/components/SignOut.svelte`) and SvelteKit's origin check is what a third-party page cannot satisfy.

The post-sign-in destination travels server-side, in the Redis payload beside the token hash, never in the emailed URL: `safeLocalPath` (`src/lib/callback-path.ts`) accepts only a same-origin, non protocol-relative path, so a tampered `callbackUrl` cannot become an open redirect, and anything rejected falls back to `/members`. Both ends of the flow say where the link points. `auth.magic.sent` carries `dest` and `defaulted`; `auth.magic.verified` carries `dest`. `defaulted` is true whenever no usable origin reached the sender, which covers every recovery-form resend, since that link's destination died with the token it replaces. `dest` is the path only: `safeLocalPath` permits a query string, so the raw value can carry a live token, and `log.ts` keys its redaction on field names rather than on values. Addresses are digested on both lines.

The gated `members`/`admin` surfaces require a signed-in user at the hooks layer (defense-in-depth) and are served with `no-store` cache headers; the group layout also forces a reload when a browser restores a gated page from the back/forward cache, so member PII is never shown from a stale snapshot.

Refusals on those surfaces cost the refused nothing. A guest opening an admin URL is redirected to `/?login=1&next=…`; a signed-in non-admin gets a 403 rendered by `group/[slug]/+error.svelte`, which names the address they are signed in as, says it is not an admin of the group, and offers sign-out as a choice. Neither touches the session, because an admin link pasted into a group thread reaches mostly non-admins, and with email-only auth every one signed out pays an inbox round trip to get back in.

## Passkeys

A passkey is a second way to sign in, beside the magic link, never instead of it. The magic link stays the way a member enrolls and the way back in when a device is lost. A skin switches passkeys off with [`auth.passkeys: false`](skin.md#sign-in); they are on otherwise.

- **Registration** happens on the member's own profile edit page (`/members/[id]/edit`), in a Passkeys card under the profile form. Only the profile's owner sees the card. A group admin editing someone else's profile does not, and the endpoint refuses them too: a passkey signs in as its member, so an admin who could add one could become anyone in the group. Adding one takes a nickname (up to 64 characters) and a session minted in the last **10 minutes**. A session's mint time is its absolute expiry minus the 24-hour lifetime, so no extra stamp is stored. An older session gets a button that mails a fresh magic link back to the same page, so a stolen session cookie cannot quietly plant a credential that signs in with no email. The options are `residentKey: 'required'` (a discoverable credential, so sign-in needs no address) and `userVerification: 'required'`, with no attestation requested. Verification passes `requireUserVerification: true`, so an attestation without the UV flag registers nothing. The member's existing credentials are excluded, so one authenticator cannot register twice.
- **Sign-in** is on both sign-in forms, beside the magic-link form: `/login` and the modal a group's landing page opens from its sign-in link. Both render `PasskeySignIn.svelte`. Where passkeys are on, the email input carries `autocomplete="username webauthn"`. The form starts a conditional-mediation request on load, so the browser lists this site's passkeys in the field's autofill, and picking one signs in with no button pressed. A "Sign in with a passkey" button runs the same ceremony in a modal and aborts the pending autofill request; closing the modal aborts it too. No credential list is sent: the browser offers whatever it holds for this site, and the server never says which addresses have a passkey.
- **Verification** looks the credential up by its id, checks the assertion's user handle against the member it belongs to, and verifies the signature against the origins and relying party below. A verified assertion mints a session through `mintEmailSession`, the function the magic link uses, with the subject `email:<addr>` taken from the member row at that moment. An address changed since the passkey was made therefore signs in as the new address. `sign_count` and `last_used_at` are updated in the same statement, conditioned on the count read before verifying, so two assertions racing on one count cannot both land.
- **User verification is required.** Sign-in options ask for `userVerification: 'required'` and verification passes `requireUserVerification: true`, so the authenticator must check a PIN, fingerprint or face, not only a touch: holding an unlocked security key is not enough. This matters beyond sign-in, because a recent passkey sign-in is what authorizes a [sign-in email change](#sign-in-email-change). An assertion without the UV flag is refused with `user_verification`, whatever the client asked for. A member whose passkey cannot verify them (some older security keys have no PIN) is told so by the sign-in form, which points them at the email link; the browser usually refuses such a key before anything reaches the server, so the form says the same when no passkey was used. Nothing deletes the stored passkey, and the member can remove it from the Passkeys card.
- **Sign-count regression is refused.** An authenticator that counts never repeats a count or goes back. A presented count at or below the stored one (when either is non-zero) means a cloned key. The assertion is refused after its signature verifies, and `auth.passkey.sign-count-regression` is logged at `warn` with the member id and both counts. Authenticators that always report 0, as synced passkeys commonly do, are unaffected.
- **Challenges** are single-use and live in Redis for **5 minutes**. A registration challenge is keyed to a digest of the session id, along with the member it was issued for. A sign-in challenge has no session to key to, so it is keyed to a digest of itself and looked up from the challenge the client signed. Both are deleted on read (`GETDEL`) before verification, so a failed attempt spends one too and a replayed response finds nothing.
- **Rate limits.** A sign-in attempt spends the magic link's per-IP counter (`magic-rl:ip`, 20 per 15 minutes), so a second sign-in method does not double what one address may try. Sign-in options are capped separately at 60 per IP per 15 minutes. That cap is wide because every login page with a capable browser asks once on load; it exists because each request leaves a key in Redis.
- **Management.** The same card lists the member's passkeys (nickname, created, last used) and removes them. Removing the last one is allowed, since the magic link still works. Deleting a member deletes their passkeys by cascade.

The relying party ID is the apex domain (`PUBLIC_BASE_DOMAIN`, else the skin's `site.domain`), so one passkey works on every subdomain. The accepted origin is `ORIGIN`, or `https://www.<apex>` when `ORIGIN` is unset. See [Configuration](configuration.md#passkeys-authpasskeys) for what moving either does.

Credentials live in `passkey_credential` (migration 18), keyed by the raw credential id and owned by `member_id` with `ON DELETE CASCADE`. They are tied to the member row rather than the address, so an email change rewrites nothing there. The row holds the COSE public key, `sign_count`, the authenticator's `transports`, `backed_up` and `device_type` as reported at registration (`backed_up` refreshed on each sign-in), the nickname, `created_at` and `last_used_at`. WebAuthn is `@simplewebauthn/server` and `@simplewebauthn/browser`, pinned to exact versions in `package.json` and installed `--frozen-lockfile`. The server code is `src/lib/server/passkey-store.ts`. `src/lib/server/passkeys.ts` holds the switch and the freshness rule, which pages read without loading the store.

Log lines: `auth.passkey.registered`, `auth.passkey.removed`, `auth.passkey.verified` (address digested, with `dest`), `auth.passkey.refused` (with the reason), `auth.passkey.register-refused` and `auth.passkey.sign-in-refused` (library errors), `auth.passkey.rate-limited`, and `auth.passkey.sign-count-regression`.

## GitHub linking

A member can prove a GitHub account is theirs and have their profile say so. Linking stores who the account is and grants nothing on GitHub by itself: the flow asks for no scope, the access token GitHub hands back is used once, to read the account, then dropped, and even with [repo access](#repo-access) configured a linked account is invited to nothing until its member requests access. Off unless the skin sets [`github_link: {}`](skin.md#github-linking).

- **What a member sees.** Their own profile edit page (`/members/[id]/edit`) has a GitHub card: "Not connected" and a Connect GitHub button, or the linked login with Reconnect and Disconnect. A group admin editing someone else's profile sees no card, and the routes refuse them, because the row vouches for whoever finishes the flow. On the profile page, a `github` [profile link](skin.md#links) whose handle is the linked login, compared without case, carries a "verified" mark whose accessible label says the member connected that account. A link with any other handle renders as it does without linking.
- **The flow.** Connect posts to `/members/[id]/github/connect`, which redirects to GitHub's authorize page with a random `state`, a PKCE `S256` challenge and no `scope`. The state, the PKCE verifier, the member and the signed-in subject go in a cookie for **10 minutes**: `__Host-github_link_flow`, host-only and `SameSite=Lax` (`github_link_flow` under `pnpm dev`, which serves plain http). GitHub returns to `/members/[id]/github/callback`, which deletes the cookie, checks it, exchanges the code with the verifier and reads `GET https://api.github.com/user` with a 5-second timeout. It stores the account's numeric `id`, which survives a rename on GitHub, and its current `login`, then redirects to the edit page through `safeLocalPath`.
- **Refusals.** The callback changes nothing and shows a sentence saying why when the visitor is not the member whose row it is (a visitor whose session ended while on GitHub gets that sentence too, not a sign-in redirect, and so does an account signed in with no membership in the group, not the access-request redirect the rest of the directory gives it; a member id that does not exist gets the same sentence, so the callback cannot be used to test which ids exist; the check runs again under the write lock, so an address change that moves the row during the GitHub round trip refuses the link), the `state` is missing or does not match the cookie (or the cookie belongs to another member or another sign-in), the member declined on GitHub, the code was already used (each code is spent in Redis before the exchange, and GitHub's own `bad_verification_code` gets the same answer), GitHub cannot be reached or answers with something unexpected, or the account is already linked to another member of the group. A [block](#repo-access) refuses too, with one sentence for every case, "This GitHub account can't be linked here. Contact the site's admins.", which never names the block or its reason: Connect refuses a blocked member before redirecting to GitHub, and the callback refuses to link a blocked GitHub id to any member of the group, checked again under the write lock so a block made during the GitHub round trip still refuses. A blocked member's card shows that sentence in place of the Connect button. Starting the flow is capped at **10 per member per hour** (`github-connect` in Redis).
- **Disconnect** clears both columns, and drops the member's repo access request unless it was denied. Reconnecting a different account drops it the same way; reconnecting the same account keeps it. Connect, reconnect and disconnect each write an `authz` [audit](#audit-trail) row, `member.github-connected`, `member.github-reconnected` or `member.github-disconnected`, whose `before` and `after` carry the login under `githubLogin`. No token is ever written to the database, a log line or the audit trail.

Stored in `member.github_user_id` and `member.github_login` (migration 24, see [data model](data-model.md#data-model)). An account links to one member per group, held by a unique index. A purge deletes the row and the link with it; a member removed by an import keeps theirs until purged. The [export](#roster-export) carries a `GitHub (linked)` column once any member in it has a link. The [import](#roster-import) recognizes that column and never writes it, nor either column by any other heading, because a link has to be proven again by its member.

**The OAuth client.** Register one per environment, and set its id and secret as `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` ([configuration](configuration.md#variables)). Either kind works: a GitHub OAuth App, or a GitHub App, which a feature acting on repositories would need anyway. The flow sends a different `redirect_uri` for each member (`https://www.example.org/members/<id>/github/callback`, or under `/group/<slug>/` outside the default group), and with wildcard matching off GitHub accepts only a redirect that matches a registered callback URL exactly. So, for either kind of client, register one callback URL per environment, the deployment's origin with a trailing slash (`https://www.example.org/`; with `ORIGIN` set, `ORIGIN`), and enable wildcard matching on it in the app's settings. Wildcard matching is not a glob: it accepts any subdirectory of the registered path and any subdomain of its host, on the same port. Because these callbacks share no path deeper than the root, that covers every path on the host and every subdomain of it, and GitHub will send a code to any of them. Enable it only where the deployment controls all of those: no subdomain someone else can point at their own server, and no path on the host that serves content another party can publish. A client registered before August 3, 2026 with a single callback URL already has wildcard matching on. GitHub documents the setting and its risk for [GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url) and [OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#redirect-urls). A dev environment registers its own client with its own origin. With `github_link` set and either variable unset, the app refuses to start and names the variable.

Log lines: `github.link.connected`, `github.link.disconnected`, `github.link.refused` (with the reason), `github.link.rate-limited` and, at boot, `boot.github-link-refused`.

## Repo access

A community whose skin lives in a private GitHub repository can let its members open pull requests against it. On a private repository that needs each person invited as a collaborator, and removed when they stop being a member. Repo access does both for one repository and one group: a member with a [linked GitHub account](#github-linking) requests access, the request is approved at once or by a group admin, and the sync invites them; the access it granted is revoked when they leave, give it up, lose the approval or are blocked. Off unless the skin sets [`repo_access`](skin.md#repo-access), which needs `github_link` too.

- **Requesting.** Linking an account invites nobody: access exposes the account to the repository's other collaborators, so the member asks for it. Their GitHub card shows "Request access to {repo}" with one sentence on what it means (read access, to fork and open pull requests, visible to the repository's collaborators). The request is a POST on the member's own profile, refused for anyone else, a group admin included, and capped at **10 per member per hour** (`repo-access-request` in Redis). It reads `GET /user/{id}` with the app's installation token to keep the account's creation date; if that read fails the request is still made and the admin page shows "unknown". A request names the GitHub id it was made for, and the sync wants the member only while they link that same id, so an approval never carries over to another account.
- **The two modes.** In `automatic` mode a request is approved as it is made (`decided_by` `system:repo-access`). In `confirmed` mode it waits, and the operators at `NOTIFY_ADMIN_ADDRESS` get one email per request linking the admin page; a failed email is logged and never fails the request. The skin's `repo_access.mode` (default `confirmed`) applies until a group admin changes the mode on the admin page; from then on the admin's choice wins. Changing `confirmed` to `automatic` approves every waiting request in the same transaction, each audited as an approval by `system:repo-access` with the mode change in `meta.modeChange`, then starts a sync. Changing `automatic` to `confirmed` changes no row: approvals stay, and only later requests wait. Neither direction removes anyone's access.
- **What a member sees.** With no request, the request button. Requested: "Requested" and Cancel request. Approved: F2's Invited or Collaborator state, or "Approved, invitation on its way" until the sync records an invitation, and Give up access. Denied: "Not approved", the admin's reason when one was given, and the date a new request is allowed. Cancel request deletes a waiting request; Give up access deletes an approval and the next sync revokes what it granted. Neither starts a cooldown.
- **Denials and the cooldown.** A denied member may request again **30 days** after the denial. Until then the button is replaced by the date. Disconnecting or relinking keeps a denial, with its date, whichever account the member links next. An admin can approve a denied request at any time from the admin page, with no new request, as long as the member still links the account it was made for.
- **Admin decisions.** Group admins of the configured group see the mode with a control to switch it; a Requests list, oldest first, with the member linked to their profile, the GitHub login linked to `https://github.com/{login}`, the account's creation date and age ("created 3 days ago (2026-12-04)", shown as a warning when the account is under 30 days old; "unknown" when the account read failed), the request time, and Approve and Deny (with an optional reason); the denials; and, on each member who has access or an approval, **Remove access**. Remove access deletes the approval and starts a sync, with no cooldown: it ends one person's access without blocking them, and they may request again. A row whose approval is already gone but whose grant remains ("Being removed") keeps the button, which then only starts the sync. Access the sync could not prove it granted ("Not managed by sync") stays listed with or without an approval, and Remove access, which still deletes the approval and starts a sync, says it has to be removed on GitHub, because the sync never revokes it. Each decision form carries the request and GitHub id the page showed; if the member has canceled, relinked or requested again since, the decision is refused with "That request has changed since the page loaded." Anyone who is not an admin of the configured group, a moderator or another group's admin included, gets the 403 every other admin action gives from every decision, mode and block action; the same actions under any other group are a 404. An admin approving their own request is allowed and audited with `meta.self: true`.
- **Blocks.** An admin can **Block** a member, chosen from the group's members, or a GitHub account, by login, resolved to its numeric id with `GET /users/{login}` when the block is made (a login GitHub does not know is refused). Each takes an optional reason. In one transaction the block unlinks every matching member (clearing `github_user_id` and `github_login`, so the verified mark goes too), deletes their requests, and records itself; the sync that follows revokes the access it granted. While it stands, the account or member cannot be linked here (see [GitHub linking](#github-linking)). The admin page lists each block with its target, login, reason, who made it and when, and an Unblock button. Unblocking restores nothing: the member links and requests again.
- **Who is invited.** Active members (`status = 'active'`) of `repo_access.group` (default `site.default_group`) whose row has a `github_user_id`, whose request is approved for that same id, and where neither the member nor the GitHub id is blocked, with the skin's `permission`: `pull` (read) or `triage`, never higher. The invite goes to the account's current login, looked up by its numeric id at the time, so a login renamed and taken by someone else since the member connected is never the one invited.
- **Organization-owned repositories only.** GitHub ignores the requested permission on a repository owned by a personal account and gives every collaborator there write access, so neither `pull` nor `triage` can be honored. Each run reads the owner first; when it is not an organization, the run stops before it invites or revokes anyone, logs `repo-access.refused`, writes a `repo-access.refused` audit row with `meta.reason` `personal-repository`, and shows the run as failed with the reason. Move the repository to an organization to use the feature.
- **What a sync reads first.** Every collaborator on the repository (`affiliation=all`, so outside, direct and org-granted access alike), every pending invitation, and every member of the owning organization. An id in any of these is never invited: GitHub's add-collaborator call also sets the permission of someone already on the repository, so calling it for a maintainer who is also a member would demote them. If any of these reads fails, the run changes nothing, revokes nothing, and records the failure.
- **Just before each invite.** The run re-reads that one account (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`, for the login it just resolved from the numeric id) and skips the invite when the account has any access, or when the login now names a different GitHub id. After the invite it compares the invitee id GitHub returns with the id it meant. On a mismatch (the login was reassigned between the lookup and the invite) it cancels that invitation at once, keeps no grant for either id, writes `repo-access.invite-misdirected` naming both ids, and logs it.
- **What it revokes.** Revokes come last, after every invite. A run revokes only when every read of GitHub it made succeeded, the per-account reads before each invite and the read after an unanswered invite included, and GitHub has not rate-limited it; otherwise the run revokes nothing and the next run tries again. It revokes only an id it invited itself, which is an id with a row in `repo_grant`, once that id is no longer wanted: the member was removed or purged, left the active state, disconnected GitHub, reconnected a different account, gave up access, had it removed by an admin, or was blocked. A pending invitation is canceled; an accepted one is removed as a collaborator. The row is deleted once the revoke succeeds, so a former member's GitHub id is not kept. If the person's role on the repository is now above `triage`, or they have since joined the owning organization, someone else gave them that access, so the sync deletes its row, writes `repo-access.revoke-skipped`, and leaves them alone.
- **One repository's grants.** Each `repo_grant` row records the repository it was made on. If `repo_access.repo` changes while rows for the old repository remain, every run fails before touching GitHub and names the old repository, since those rows say nothing about who this feature invited on the new one. Settle them first: point `repo_access.repo` back so the sync can revoke them, or revoke the old access by hand and delete the rows.
- **An invite with no answer.** The row is written before the invite, and until GitHub's answer is recorded it is a reservation, not a grant. If GitHub never answers, or answers with a 5xx, the invitation may still have landed, so the row stays. The run looks for the invitation straight away; whichever run first sees it records it and writes its one `repo-access.invited` row (`meta.recovered`). A row whose invitation never appears is re-sent while the member is wanted and dropped silently once they are not. A 4xx answer drops the row on the spot; if that write fails, the reservation stays and is settled by the rule below like any other.
- **What makes a reservation a grant.** Only an invitation GitHub shows this app sent: its `inviter` is the app's bot account (`<app-slug>[bot]`, read from `GET /app` with the app's own JWT, only on a run that needs it). If GitHub instead shows the account as a collaborator with no such invitation (the invitation was accepted before any run recorded it, or an admin added the person), or shows an invitation someone else sent, the sync cannot prove that access is its own: it deletes the reservation, keeps no grant, writes `repo-access.grant-unconfirmed` (`meta.seenAs` is `collaborator` or `invitation`) and logs it. That person's access then outlives their membership unless an admin removes it, and the admin page lists them as not managed here. The alternative is removing access this feature may not have granted. If reading the app's identity fails, the reservation is left for the next run and the run revokes nothing.
- **Invitations.** An invitation accepted on GitHub moves the row to `granted` on the next run. An invitation that expired unaccepted (GitHub expires them after 7 days) is canceled and sent again. A declined or hand-canceled invitation leaves the member wanted and not on the repository, so the next run invites them again; a member who does not want access disconnects GitHub. Changing `permission` applies to new invitations only, since an existing collaborator is never called with add-collaborator.
- **Limits.** GitHub rate-limits API calls and caps how many invitations one repository may send in 24 hours. Either stops that run's invitations without an error (the outcome reads `limited`), including a rate limit on a read made during the invites; the next run starts again with whoever is still not invited, lowest GitHub id first. A rate limit also holds that run's revokes until the next run; the invitation cap does not, since a revoke is not an invitation.
- **When it runs.** After a membership request is approved, after a member is removed, after a member connects, reconnects or disconnects GitHub, and after an access request, approval, give-up, removal, block or switch to `automatic`, each once the write has committed and never as part of it: a GitHub outage cannot fail an approval, a removal or a connect. Also hourly, on an in-process timer started at boot (the first run 1 to 2 minutes after boot, then every 60 minutes), so a change no trigger sees (a roster import that removes members, an invitation accepted on GitHub) lands within the hour. A Postgres advisory lock keeps two runs from overlapping on one replica or many; a run that finds the lock held retries a minute later. Requests during a run fold into one more run after it.
- **What members and admins see.** The member's own GitHub card on their edit page says "Invited", with a link to `https://github.com/<repo>/invitations` to accept, or "Collaborator". Group admins of the configured group get a Repo access page in the admin area (`/admin/repo-access`) listing each member with access or an approval and their state (Invited, Collaborator, Not invited yet, "Being removed" for a grant whose approval is gone, or "Not managed by sync" for an account with no grant whose latest sync record left access on GitHub the sync does not own: `repo-access.grant-unconfirmed`, `repo-access.invite-hit-collaborator`, or `repo-access.revoke-skipped` (an org member or a role above triage), with no later `repo-access.invited` or `repo-access.revoked` for that id; the row stays whether or not an approval remains, linked to the repository's collaborator settings on GitHub so an admin can remove that access by hand), the last run's time and outcome, and a Sync now button. Every other group's page is a 404.
- **When a sync fails.** A failed run is reported, not repaired: it stops, records the failure, and the next run (within the hour) or Sync now picks up from what GitHub and the database then show. While the latest run is failed, the admin page shows a notice with the reason and the one thing to do. The operators at `NOTIFY_ADMIN_ADDRESS` get one email when a run fails after a success, not one per failed hourly run. Every failure maps to one of three actions:
  - **Wait or press Sync now**, for a GitHub outage, a rate limit, a timeout or a database error.
  - **Check the GitHub App**, for a 401, a 403 that is not a rate limit, or a 404: the app was deleted or uninstalled, or `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_B64` no longer match it. Fix it as described under The GitHub App below, then press Sync now.
  - **Fix `repo_access` in `skin.yaml`**, when the repository is owned by a personal account, the group doesn't exist, or the grant rows belong to a different repository, then redeploy.

  A failed email is logged and never changes the run's outcome.

- **A database error mid-run.** Each write is its own transaction, so a failed one rolls back alone. An invite or an acceptance commits its audit row in a transaction of its own before the grant row changes, and that audit is written at most once per invitation (`meta.invitationId`) or per acceptance (`meta.invitedAt`). So a grant row that fails to change keeps its audit, and a retry or a later run that records the change does not write a second one. Every acceptance a run's snapshot shows is recorded independently: a failure for one account fails the run, is logged as `repo-access.completion-unrecorded` if its retry fails too, and does not stop the others. The run then records itself as failed, with a `repo-access.sync-failed` row and the admin page's last run, before passing the error on; GitHub may hold the one change whose row did not commit, and the next run records it from the rows. If that record cannot be written either, the run logs `repo-access.failure-unrecorded`.
- **Audit.** Each invite (`repo-access.invited`, with `meta.resent` for an expired one sent again and `meta.recovered` for one whose answer was lost), acceptance seen (`repo-access.accepted`, written before the revoke when the person has already left), revoke (`repo-access.revoked`), skipped revoke (`repo-access.revoke-skipped`), misdirected invitation (`repo-access.invite-misdirected`), reservation dropped because its access could not be proven to be this feature's (`repo-access.grant-unconfirmed`), refused personal repository (`repo-access.refused`) and failed run (`repo-access.sync-failed`) writes an `authz` [audit](#audit-trail) row whose `meta` carries the repository, the GitHub id and the login. Runs triggered by a write or the timer are attributed to `system:repo-access`, Sync now to the admin who pressed it. So does each request (`repo-access.requested`), cancel (`repo-access.request-canceled`), give-up (`repo-access.given-up`), approval (`repo-access.approved`, by an admin or by `system:repo-access`, with `meta.previous` for a denied one approved later), denial (`repo-access.denied`, with `meta.reason`), admin removal (`repo-access.removed`), request dropped by a link change or a block (`repo-access.request-dropped`, with `meta.reason`), mode change (`repo-access.mode-changed`, `meta.from` and `meta.to`), block (`repo-access.blocked`, with the members it unlinked) and unblock (`repo-access.unblocked`); each names the member in `meta.memberId` and, for a decision, the admin as the actor.

**What the sync never does.** It never calls add-collaborator for anyone it read as a collaborator, invited or in the owning organization, so it never changes their permission. It never removes or uninvites anyone it did not invite on this repository, so a collaborator added by hand stays. It never grants more than `triage`. It never revokes on a run whose reads did not all succeed. It never invites anyone to a repository owned by a personal account. It touches one repository, the one named in the skin.

**Where that guarantee stops.** GitHub's API has no create-only add-collaborator call and no conditional write, so the guarantee holds against the state a run read. This app's runs are serialized, but a GitHub admin or another integration that grants the same person access between the run's read and its invite is outside it: the invite then sets that person's permission to `repo_access.permission`. The pre-invite re-read narrows that window to the time between one GET and one PUT; it cannot close it. A misdirected invitation the run fails to cancel is logged and audited with `canceled: false` and needs canceling by hand.

**The GitHub App.** The sync authenticates as a GitHub App, not as a person, through the pinned `@octokit/app`, which signs the app's JWT and mints a short-lived installation token. Create the app under the account that owns the repository with these permissions and nothing else:

- Repository permissions: **Administration**, read and write. Collaborators and invitations are administration endpoints.
- Organization permissions: **Members**, read. The sync reads the organization's members so it never invites one.

Repository **Metadata**, read, comes with every GitHub App and cannot be turned off; the pre-invite permission read uses it, and so do the account reads a request (`GET /user/{id}`) and a block (`GET /users/{login}`) make.

Turn on the organization setting **Require two-factor authentication** (organization settings, Authentication security). GitHub applies it to outside collaborators as well, so every account the feature invites has 2FA. `GET /app`, which tells the sync its own bot account, is made with the app's JWT and needs no permission.

No webhook, no events, no user authorization. Install it on the one repository only ("Only select repositories"), never on all of them. Set the app's numeric id as `GITHUB_APP_ID` and its private key, base64-encoded on one line (`base64 < app.private-key.pem | tr -d '\n'`), as `GITHUB_APP_PRIVATE_KEY_B64` ([configuration](configuration.md#variables)): the env file carries no line breaks and the compose stack mounts no secret file. Every GitHub call has a 10-second timeout. The key is never logged or written into an error; a failed call is reported by its name and HTTP status alone.

**Forks on a private repository.** A collaborator with `pull` or `triage` cannot push a branch, so they open a pull request from a fork. On a repository owned by an organization, two organization settings make that work:

- **Allow forking of private repositories** (organization settings, Member privileges, Repository forking), and the same setting on the repository itself.
- **Run workflows from fork pull requests** (organization settings, Actions, General, Fork pull request workflows in private repositories), with **Send secrets and variables to workflows from fork pull requests** left off, so a fork's pull request runs checks without the repository's secrets.

Stored in `repo_grant` and `repo_sync` (migration 25), and `repo_access_request`, `github_block` and `repo_access_mode` (migration 26); see [data model](data-model.md#data-model). Migration 26 turns every existing grant into an approved request (`decided_by` `system:migration`), so deploying it revokes nobody; a linked member without a grant has no request and must ask. With `repo_access` set and either variable unset, or a key that does not decode to a PEM, the app refuses to start and names the variable; with `repo_access` and no `github_link`, the skin fails to load.

Log lines: `repo-access.synced` (with counts), `repo-access.limited`, `repo-access.sync-failed` (with the reason), `repo-access.sync-error`, `repo-access.invite-skipped` (access gained since the snapshot), `repo-access.invite-misdirected`, `repo-access.cancel-failed`, `repo-access.refused` (a personal repository), `repo-access.read-failed` (a read during the invites; that run revokes nothing), `repo-access.grant-unconfirmed`, `repo-access.completion-unrecorded` (a GitHub change or acceptance whose record failed twice, with the account), `repo-access.failure-unrecorded` (a failed run whose record could not be written either), `repo-access.request-rate-limited`, `repo-access.profile-unread` (a request's account read failed), `repo-access.request-unwatched` and `repo-access.request-notice-failed` (the request email), `repo-access.block-lookup-failed` and, at boot, `boot.repo-access-refused`.

## Sign-in email change

The sign-in address is the identity key: `member.email` and `member.ident_subject` in every group the member belongs to, the `group_admin` rows that make them an admin, the `member_star` rows they starred with, and the Redis index of their sessions. A member changes it themself, from a Sign-in email card on their own profile edit page (`/members/[id]/edit`). A group admin editing someone else's profile sees no card and the endpoint refuses them, because whoever sets the address can sign in as the account. The flow follows the usual pattern for this: recent sign-in to request it, proof of the new address to apply it, and a notice to the old address with a way back.

- **Request.** The card posts to `/members/[id]/email` and needs recent re-authentication, checked against how and when the session was minted (`auth` on the Redis session: `magic-link`, `passkey` or `email-change`, with a timestamp). Where the account has a passkey on any of its member rows and passkeys are on, only a **passkey sign-in from the last 10 minutes** counts: the card offers "Confirm with a passkey", which runs a passkey sign-in and comes back here, and a magic-link sign-in is refused with `passkey`. Where it has none, or the skin sets `auth.passkeys: false`, any session minted in the last **10 minutes** counts, the same freshness rule passkey registration uses, and the card offers "Email me a fresh sign-in link" to the current address. A session minted before the `auth` stamp existed counts as a magic link. The new address must be syntactically valid and differ from the current one; those two refusals are shown, since they say nothing about anyone else. An address that belongs to another member of any group, or to a group admin with no member row, gets exactly the answer a free one does ("if that address can be used, a link is on its way") and no mail. The free path mints its token and sends the link after the response returns, so the server work done before the answer is the same on both paths and response time does not separate them either.
- **Confirm.** A link goes to the new address. It is an ordinary magic-link token with `purpose: 'email-change'` in its Redis payload, single-use, **30 minutes**, and spends the same [send limits](#auth-magic-link) as a sign-in link. Each consumer names the purpose it accepts, so a sign-in link cannot confirm a change and a change link cannot sign anyone in; a token presented at the wrong page is refused without being spent. The link opens `/auth/email`, which only peeks on GET; the "Confirm this address" button spends it, for the mail-scanner reason given under [Auth](#auth-magic-link).
- **Binding.** A change link is bound to the member row it was requested from and that row's `member.identity_epoch` at the time, not to the address. Every move of an account (a confirmed change, an undo, the operator script) sets a new epoch, from one sequence, on all of the account's rows, so a link requested before any move stops working: of two pending changes, the first one confirmed wins and the other is refused, and an undo ends every change link the account had outstanding. A link whose member row no longer holds the address it was requested from is refused the same way, so a link cannot move whoever takes over a freed address.
- **The move.** Confirming runs one transaction (`confirmChangeIn`, `src/lib/server/email-change-core.ts`). It finds the account through the bound member row: every member row, in any group, holding that row's address. It takes the member-write lock of each of those groups in id order and locks the rows, takes the identity lock exclusively, re-checks the binding, and checks that no member or admin holds the destination. The schema keeps an address unique only within a group, so the identity lock is what keeps it to one account across groups: every write that puts an address on a member or admin row (a profile created by approval or by hand, a roster import, an admin grant, another move) holds it shared through the triggers of migration 21, so the move sees every claim that has committed and none can start until the move commits. A claim racing a confirm therefore wins if it got there first, and the confirm is refused as taken. Writers take it after their group lock, as the move does, so the two orders never cross. It rewrites `member.email` and `member.ident_subject`, the `group_admin` rows, the `member_star.starrer` rows and the `member_avatar` row (so the uploaded photo and its public URL move with the address; a photo row already at the destination belongs to nobody and is replaced), records the undo grant, and writes one `member.email-changed` audit row per group. A membership that appears between finding the account and locking its groups reruns the transaction, up to three times. Then every session under the old subject is deleted, the confirming browser gets a fresh session for the new address, and it lands where the request was made. If the new address was taken in the meantime, nothing moves and the page says so.
- **Notice and undo.** After the commit, the old address gets a notice naming the new one, with an undo link: `purpose: 'email-revert'`, single-use, **7 days**. The token names a row in `email_revert_grant`, which holds the account's member ids, the address to restore and the epoch the change set. Undoing finds the account through those member ids, wherever its address has moved since, and takes in every group it belongs to now, including ones joined after the change. A member row created at the account's address while a grant is live is added to the grant's member ids (a trigger, migration 21), so the undo still reaches that membership after every row the grant was issued for has been deleted. It runs the same rewrite back to the old address, deletes every passkey on the account's rows (a hijacker may have enrolled one, and a passkey signs in as whatever address its member holds), revokes the sessions of every address involved, and writes `member.email-reverted` audit rows. It spends its grant and voids every grant issued after the change it undoes, so a hijacker who changed the address a second time cannot use the undo link mailed to their own address to take it back. Earlier grants stay valid, since they restore addresses the owner held, and a later undo cannot void an earlier one. It does not sign the clicker in; they sign in with a magic link like anyone else. A failed notice send is logged at `error` as `auth.email-change.notice-failed` and does not undo the change.

Passkeys are keyed by member id (see [Passkeys](#passkeys)), so a change by the member leaves them in place and they sign in as the new address. Membership requests in `access_request` are keyed by address and do not move.

The audit rows carry the old address in `actor_email` and `meta.from`, and the new one in `target_email` and `meta.to`; `before` and `after` hold the same addresses digested, as every `email` key is. For a revert, `actor_email` is the address being restored. A member who has lost both addresses is an operator task: see [Operations](operations.md#member-lost-both-sign-in-addresses).

Log lines: `auth.email-change.requested` (with `sent`, false for a taken or rate-limited address), `auth.email-change.confirmed`, `auth.email-change.refused` and `auth.email-revert.refused` (with the reason), `auth.email-revert.confirmed`, `auth.email-change.send-failed` and `auth.email-change.notice-failed`.

## Homepage showcase

The band of member faces at the bottom of the public landing (`/`) and of its signed-in preview (`/home`) shows active members who ticked the public-profile opt-in, and nobody else. Each entry is a name and a photo; a guest's payload carries nothing more.
A skin that declares no public-profile field has nobody who opted in, so its showcase is always empty, whatever the settings below say.

Group admins control it from the **Member showcase** section of `/admin/landing`, a form of its own below the Markdown editor:

- **Show members on the public homepage** (on by default). Off hides the band on both `/` and `/home`, and neither page reads the roster for it. No member's opt-in changes, so turning it back on shows the same people.
- **Maximum members shown** (blank by default, meaning every opted-in member). A whole number from 1 to 500; anything else is refused with the range named. The form shows how many members have opted in now, beside the field.
- **Show a random selection on each visit** (off by default, meaning ordered by name). On, each page load draws its own selection: with a limit, a random subset of the opted-in members, not a shuffle of the first ones by name. Nothing stores the draw, and the public landing answers with `cache-control: private, no-store` so a shared cache cannot pin one selection for everyone.

The settings are the `showcase_*` columns on `group` (see the [data model](data-model.md#data-model)). Their defaults are the showcase as it was before the settings existed. A save writes all three and a `showcase.updated` audit row in one transaction; a save that changes nothing writes no audit row.

## Membership requests

Requests live in the `access_request` table.

- A **guest** gets there through `/join`, which the landing page's "Not yet a member? Register" links to (the "Login" button keeps the sign-in modal). The page lists the three steps before its email input: confirm your email, fill in the form, wait for an admin. It states that an admin reviews each request by hand, that there is no set turnaround, and that only an approval sends an email. Its form sends the same magic link `/login` does, with `/request` as the destination. A visitor already signed in is redirected to `/request`, or to `/members` if they are in.
- A signed-in **non-member** lands on `/request`. The form collects first and last name (or one name, where the skin has one name field), one checkbox per `affiliation` field the skin declares, free-text other affiliations, the public-profile opt-in, and each `links` field the skin declares, shown as the profile edit form shows it; email is read-only from their verified login. It requires exactly what the skin marks `required`, in the browser and on the server: a name control whose field is required, and a link in a required `links` field. No affiliation is ever required. Submitting writes a pending row and notifies the admins on `NOTIFY_ADMIN_ADDRESS` (if set). Five submissions per address per hour, then `429`.
- The values are stored in `access_request.data` keyed by the same field-schema keys `member.data` uses (`firstName`, `fellow`, `links`, …), with checkboxes as `TRUE`/`FALSE` and links as the `{site, handle}` list a member's are stored as, checked by the same rules before the row is written. The payload is open-ended rather than one column per field: anything the form collects later lands there without a migration. Approval splits it into `member.data` and `member.private_data` by each field's visibility, copying the links list as it is. The admins' request card shows one row per link, named by its site and linked to the built address.
- **One pending row per address per group**, enforced by the partial unique index `access_request_pending_uniq`. Submitting again while pending updates that row. Submitting after a denial adds a new pending row and keeps the denied one, so the admin card shows that this person was denied before, with the date and the reason. Resubmission is never blocked; the rate limit slows a loop.
- The **public-profile opt-in is unticked** on that form, so registering puts nobody on the public homepage showcase. A requester either ticks it there or turns it on later at `/members/<id>/edit`. The answer is stored explicitly, so what approval copies into the member row is the requester's choice and not a default. Existing members are a separate case: every row that predates this form is checked and stays checked, by decision.
- **Admins** and **moderators** review at `/admin/requests` (linked from the Admin home, and the only admin page a moderator's nav shows; see [Admin access](#admin-access)). A moderator works this queue exactly as an admin does: the same Approve and Deny, the same `request.approved` and `request.denied` audit rows with the moderator as actor, and the directory open to them so they can check a requester against it. A member who holds neither role, and a guest, get `403` from the page, its data and both actions. Both actions take the request's **id**, never the email, so a click cannot act on a request created for the same address after the page rendered. Each request card has a copy button after the name and another after the email, which put that text on the clipboard as shown; the name button appears only when the request has a name, so a card headed by its email or by the "Unnamed request" placeholder offers no name to copy. Copying needs a secure origin (HTTPS or `localhost`), because browsers expose the clipboard nowhere else; on any other origin, or when the browser refuses, the button announces that the copy failed and the text can be selected by hand.
  - **Approve** runs in one transaction: lock the row with `status = 'pending'` in the predicate, create the member from `data` through `member-write.ts` (which writes a `member.created` audit row), mark the request `approved`, and write a `request.approved` audit row. A second approval of the same request finds nothing pending and is refused with `409`, so it can never create a second member. An address that is already an active member keeps its profile. The welcome email goes out after the commit and never fails the approval.
  - **Deny** marks the request `denied` with an optional reason, writes a `request.denied` audit row, then signs the applicant out. Revoking the sessions happens after the commit and never fails the denial.
  - A read-write [API](#api) token approves and denies through the same code, `approveAndNotify` and `denyAndRevoke` in `src/lib/server/requests.ts`, so the transaction, the audit rows, the approval email and the session revocation are identical whichever way the decision arrives.

## Admin access

A visitor is a group admin if **either** of these holds (resolved server-side by `groupRole`, which `resolveGroupAdmin` narrows to admin):

- **`ADMIN_SUBJECTS`** env: comma-separated **subjects** (e.g. `email:you@example.com`) who are **global superadmins** across every group. Checked first and with no database read, so it still works with Postgres down. The bootstrap and break-glass path:

  ```dotenv
  ADMIN_SUBJECTS=email:you@example.com
  ```

- **`group_admin`** table: per-group grants, keyed by subject (`email:<address>`, lowercased), each with a `role` of `admin` or `moderator`. Only a row whose role is `admin` makes its subject a group admin. Managed from **`/admin/access`**: list the group's grants with their roles, grant an email address as admin or moderator (the address must belong to an active member of the group, but need not have signed in yet), change a grant's role, revoke either role. A grant to an address that already holds one leaves its role as it was; changing it is a separate action. Each grant, role change and revoke writes an `authz` row to the audit trail in the same transaction (`group-admin.granted`, `group-admin.role-changed`, `group-admin.revoked`), with the role in `meta`. An admin cannot revoke their own grant or change their own role, so a group is never left without an admin by a slip; `ADMIN_SUBJECTS` stays the way back in. Changes to one group's grants take a lock on the group and re-check under it that the actor still holds `admin` (a `moderator` row does not pass), so two admins revoking each other cannot both succeed, and an admin demoted mid-request changes nothing. If the lookup fails, the visitor is treated as holding no role rather than shown an error. `pnpm seed` does not copy `ADMIN_SUBJECTS` into `group_admin`, so taking a subject out of `ADMIN_SUBJECTS` ends its admin access everywhere. A `group_admin` row that an earlier seed wrote for such a subject stays until an admin revokes it; revoking it removes only that group grant, and the account keeps admin access while it is still in `ADMIN_SUBJECTS`.

Admins see the **Admin** nav item, reach `/admin/*` (overview, landing editor, membership requests, roster import and export, admin access, API tokens, audit trail, and repo access where the skin's `repo_access.group` is this group), can edit any member's profile, and get into the directory even without a member row of their own.

Access comes in three tiers. Each admin page, its data request and each of its form actions check the tier for themselves, so a page a tier does not reach answers `403` however it is requested.

| Tier      | Who                                                        | Reaches                                                                                                                                             |
| --------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin     | `ADMIN_SUBJECTS`, or a `group_admin` row with role `admin` | every admin page and action above, every member's private fields and edit form, the directory                                                       |
| Moderator | a `group_admin` row with role `moderator`                  | `/admin/requests` (the queue, Approve and Deny) and the directory as a member reads it; the Admin nav item opens on Requests and lists nothing else |
| Member    | an active member row                                       | the directory and their own profile; no admin page                                                                                                  |

Every community role is held by a member. On `/admin/access`, the grant action and the role-change action refuse with a `400` that names the address and says it is not an active member of this group, unless the address (or the grant's subject) resolves to an active member row of this group. The check applies to both roles, runs inside the change's transaction after the admin re-check, never binds a sign-in subject to the member row it finds, and writes no grant and no audit row when it refuses. A member row in another group, or a removed one, does not count. Revoking is never refused on membership grounds.

The operator is the one exception. `ADMIN_SUBJECTS` is how someone runs the site without being a member: those subjects hold no `group_admin` row and need none, and stay admin in every group whether or not they are a member anywhere.

Grants made before this rule, or whose holder has since left the roster, keep working; nothing revokes them automatically. `/admin/access` marks each such grant with **Not a member**, and an admin can revoke it from there.

## API

A group admin can give a script access to that group's member directory and membership request queue without handing it a session. The API lives under `/api/v1/groups/<slug>/` and authenticates with a per-group bearer token, nothing else.

### Tokens

Tokens are minted and revoked at **`/admin/api-tokens`** (Admin > API tokens), which only a group admin reaches: a moderator neither sees it in the nav nor loads it, and gets `403` from the page, its data request and both its actions.

- **Create** takes a name (1 to 100 characters) and a level, read-only or read-write. The page then shows the token once, with a copy button. It is never shown again, not on reload and not in the list, because the server no longer has it.
- **Revoke** ends a token. The next request made with it gets `401`. A revoked token stays in the list, marked with the date, and cannot be restored; mint a new one instead.
- The list shows each token's name, level, who created it and when, when it was last used, and whether it is revoked.

A token reads `cc_<id>_<secret>`: the token's uuid, then 32 random bytes encoded base64url (43 characters). Only the SHA-256 of the secret is stored, in [`api_token`](data-model.md#data-model). The plaintext is never logged and never written to the audit trail; log lines and audit rows name a token by its id and name.

Creating a token writes an `api-token.created` audit row and revoking one an `api-token.revoked` row, both in the `authz` category with the admin as actor and the token's name and scopes in `meta`.

### Scopes

A token holds a set of scopes. A read-only token holds `read`; a read-write token holds `read` and `write`.

| Scope   | Reaches                                                       |
| ------- | ------------------------------------------------------------- |
| `read`  | the member list, one member, the pending request queue        |
| `write` | approving and denying a membership request (needs `read` too) |

### Authentication

Send the token in an `Authorization` header:

```sh
curl -H "Authorization: Bearer cc_…" https://example.org/api/v1/groups/<slug>/requests
```

The API reads that header and nothing else. A session cookie is ignored, so a signed-in admin's browser cannot be made to call the API from another site, and a request that carries a session cookie and no `Authorization` header gets `401`. The browser-only controls in `src/hooks.server.ts` skip these routes, matched on the resolved route id: the cross-site origin check, the site gate (`SITE_GATE=password`) and the session lookup. A script needs no gate cookie, and a cross-site request carrying only a session cookie gets the API's JSON `401` rather than the origin check's text `403`. A cross-site page still cannot call the API with a token, since sending `Authorization` from another origin needs a CORS preflight the app never answers. Every other route, and any `/api/` path that matches no API route, keeps the origin check and the gate. The security headers apply to API responses as to every other.

Each request is checked in this order, and the first failure answers:

1. **The token.** A missing or malformed header, an unknown token, a wrong secret, a revoked token, or a token minted for another group all get the same `401` with the body `{"error":"unauthorized"}` and `WWW-Authenticate: Bearer`. The response does not say which check failed. A token authenticates for one group only: the group is resolved from the token, and a slug in the URL that is not that group's gets the same `401`, whether it names another group or none at all. A token cannot be used to learn which other slugs exist.
2. **The group.** When the slug is the token's own group but that group is no longer active, the answer is `404` `{"error":"not_found"}`.
3. **The rate limit.** 120 requests per token per 60-second window, counted in Redis with the same fixed-window counter as the sign-in limits. Past it, `429` `{"error":"rate_limited"}` with `Retry-After: 60`. Only an authenticated request spends a token's allowance, so nobody else can exhaust it.
4. **The scope.** A `write` endpoint called with a read-only token gets `403` `{"error":"insufficient_scope"}`.

An authenticated request also moves the token's last-used date, at most once a minute.

Every response is JSON and carries `Cache-Control: private, no-store, max-age=0`.

### Endpoints

All paths are relative to `/api/v1/groups/<slug>`.

#### `GET /members`

Scope `read`. The active members, ordered as the directory orders them (by name, then address).

- Query: `limit`, an integer from 1 to 200, default 50; `cursor`, the `nextCursor` of the previous page.
- `200`: `{"members": [ … ], "nextCursor": "<member id>" | null}`. Each member is `{"id", "ref", "name", "city", "avatarId"}`: what the directory shows an admin, plus `ref` (the username, or the id when there is none) for building `/members/<ref>`, and `avatarId` for `/avatar/<avatarId>` (null without a photo). No address, no profile field, no private field.
- `nextCursor` is null on the last page. The cursor is the id of the last member returned, so a member added or removed elsewhere in the list does not shift the next page.
- `400` `{"error":"invalid_limit","max":200}` for a limit out of range or not an integer. `400` `{"error":"invalid_cursor"}` for a cursor that is not a uuid or names no active member; start again from the first page.

#### `GET /members/<id>`

Scope `read`. One active member, by uuid or username, in the same form as the list.

- `200`: `{"member": { … }}`.
- `404` `{"error":"not_found"}` when no active member of this group matches.

#### `GET /requests`

Scope `read`. The pending membership requests, oldest first, as Admin > Requests shows them.

- `200`: `{"requests": [{"id", "email", "name", "details", "priorDenials"}, …]}`. `details` is the list of `{"label", "value", "href"?}` rows the request card shows; `priorDenials` is `[{"at", "reason"}, …]`, this address's earlier denials in this group, newest first.

#### `POST /requests/<id>/approve`

Scope `write`. No body. Approves the request exactly as the Approve button does: the member row, the `request.approved` and `member.created` audit rows, then the approval email.

- `200`: `{"id", "status": "approved", "memberId"}`. `memberId` is null when the address was already an active member, whose profile is left as it was.
- `409` `{"error":"not_pending"}` when the request was already approved or denied.
- `404` `{"error":"not_found"}` when no request in this group has that id.

#### `POST /requests/<id>/deny`

Scope `write`. Optional JSON body `{"reason": "…"}`, at most 500 characters after trimming; an empty body, `{}` or a null reason denies with no reason. Denies the request exactly as the Deny button does: the `request.denied` audit row, then the applicant's sessions revoked. No email is sent.

- `200`: `{"id", "status": "denied"}`.
- `400` `{"error":"invalid_json"}` for a body that is not a JSON object; `400` `{"error":"invalid_reason"}` for a reason that is not a string or is longer than 500 characters. Nothing is decided.
- `409` and `404` as for approve.

### Audit

A write made with a token is recorded with `actor_subject` `token:<token id>`, no `actor_email`, and the token's name as `meta.tokenName`, on every row it writes (`request.approved`, `request.denied`, `member.created`). The request's `decided_by` is the same `token:<id>`.

### Left out on purpose

No token reaches any of these, whatever its scopes; they stay behind an admin session:

- granting, changing or revoking admin and moderator access (`/admin/access`)
- minting, listing or revoking API tokens
- the roster import and export
- the landing page and showcase settings
- location search settings
- repo access
- the audit trail
- editing or deleting a member's profile, and anything else not listed under [Endpoints](#endpoints)

Leaving out every function that grants access means a leaked token can never widen its own reach: the worst a leaked read-write token does is decide membership requests, and revoking it stops that on the next request.

## Roster export

`/admin/export` downloads the roster as a CSV. The admin overview links three of the four variants, all but `?removed=1`. Group admins only, checked by the same `requireGroupAdmin` every admin action uses: the file is every member's address in one request, where the directory otherwise shows the same data a page at a time.

| Query                  | Rows                 | Columns                                   | Filename                                         |
| ---------------------- | -------------------- | ----------------------------------------- | ------------------------------------------------ |
| (none)                 | active members       | `Email` and every `members` field         | `<slug>-members-<date>.csv`                      |
| `?private=1`           | active members       | adds every private field and `x.*` column | `<slug>-members-PRIVATE-<date>.csv`              |
| `?removed=1`           | adds removed members | adds `Status` (`active`, `removed`) last  | `<slug>-members-with-removed-<date>.csv`         |
| `?private=1&removed=1` | every member         | both of the above: the full export        | `<slug>-members-PRIVATE-with-removed-<date>.csv` |

Only the literal value `1` turns a variant on; anything else gets the narrower file. A `?private=1` export writes a `data` audit row, `members.export-private`, naming the admin, whether removed members were included and the row count. The row and the read share a transaction, so if the row cannot be written no file is sent. The default and removed-only variants are not audited.

The file format:

- **Columns** are the `label`s from `DEFAULT_FIELD_SCHEMA`, in its order (see [member fields](data-model.md#member-fields)), so the file reads like the profile form. `Email` is in every variant even though the field is private, because it is the identity an import matches on; its value is `member.email`, the address the member signs in with. A `?private=1` file adds `Email (stored)` right after it: the Email field as stored, which is a separate value. A roster imported from elsewhere can store an Email that is not the sign-in address, so the two can differ, and the stored one can be a list or an object. An empty `Email (stored)` cell means the member has no stored Email; it is never filled in from the sign-in address, nor the other way round. `x.*` columns follow every declared field under their original header text, or under the full `x.<header>` key when that text could be misread: it repeats a field label, `Email (stored)`, `Status` or `GitHub (linked)` (ignoring case and surrounding spaces), starts with `x.` itself, or is blank or padded. So a heading reads back without the roster: `Email` is the sign-in address, `Email (stored)` is the Email field, any other field label is that field, `Status` is the status, a heading starting `x.` is that key, and any other heading is `x.<heading>`, which is also what a column an admin adds becomes. A full export refuses a stored key that is neither a field nor `x.*`, naming it, rather than leave its values out of the file.
- **Rows** are sorted by address. An empty cell means the member has no value; a stored empty string and a missing key are the same state.
- **Values** that are strings are written as they are. Anything else (a list, an object, a number, `true`, `null`) is written as `json:` followed by its JSON, so `["a,b","c"]` keeps its two elements and `{"unit":"ops"}` its content. A string that itself starts with `json:` is written the same way, as `json:"json:…"`, so no member's text can be read back as a structured value. A number keeps the digits PostgreSQL stores, at any precision or size, so `json:9007199254740993` and `json:1e400` come back as written rather than rounded to the nearest double or turned into `null`.
- **Links** are one column per `links` field holding the member's entries as `site:handle` pairs separated by spaces, in their stored order (`linkedin:ravinald mastodon:ravi@mastodon.social website:https://example.org/`). No accepted handle holds a space or a quote, so each is written as stored.
- **Encoding** is UTF-8 with a byte order mark (BOM). Without it Excel reads the file as the local code page and mangles every non-ASCII name.
- **Quoting** follows RFC 4180: records end in CRLF, and a cell holding a comma, a quote or a line break is quoted, quotes doubled. Line breaks inside a cell are kept as they are, so a multiline Bio survives the round trip.
- **The apostrophe.** A cell starting with `=`, `+`, `-`, `@`, a tab, a carriage return or an apostrophe is written with one extra apostrophe in front, so a spreadsheet shows `'=SUM(A1:A9)` as text instead of running it. This is deliberate: a member's profile is untrusted input, and the file is opened by people who should never have to think about formula injection. The import strips exactly one leading apostrophe, which is why an apostrophe the member typed is doubled on the way out.

**The round-trip contract:** importing an unmodified full export produces a zero-row diff. The reader and writer are one module, `src/lib/server/csv-core.ts`, that the export and the import both use, so their escaping cannot drift apart. The heading and value conventions above are `columnHeading`/`columnKey` and `encodeCell`/`decodeCell` in `src/lib/server/member-export.ts`, each the other's inverse, for the same reason. `readMemberCsv` there states the contract as code: it returns each row's sign-in address, status and stored values separately. The import (see **Roster import**) reads the same headings and cells through the same two functions, but not through `readMemberCsv`, which turns an unknown heading into a new `x.*` field.

Without a browser, `scripts/export-members.ts` writes the same file over the script pool, with `cli:export-members` as the audited actor:

```bash
pnpm export-members example --private --out roster.csv
deploy/run.sh export-members example --private --removed > roster.csv
```

It refuses to print the roster to a terminal, and `--out` creates the file `0600` and refuses to overwrite one that exists.

The endpoint is a `+server.ts`, which `route-guards.test.ts` does not discover the way it discovers form actions under `admin/`. It is listed there by hand beside the star endpoint; a new endpoint under `admin/` needs the same entry or it sits outside the test that proves an outsider gets nothing.

## Roster import

`/admin/import` (**Import roster** in the admin nav) bulk-edits the roster from a spreadsheet: export, edit in Excel, Numbers or Sheets, upload, read the preview, apply. Group admins only, through `requireGroupAdmin`; both steps are form actions, so `route-guards.test.ts` discovers them without a hand-kept entry. The code is `src/lib/server/import-core.ts` (pure: decoding, headings, validation, diff, digest, guard rails) and `src/lib/server/member-import.ts` (the lock, the SQL, the audit rows).

**Two modes.** **Merge** is the default: rows in the file are added or updated, and members missing from the file are untouched. It has no removal statement at all, and it ignores a `Status` column with a warning. **Replace** treats the file as the whole roster: a row is an active member unless its `Status` cell says `removed`, and every active member whose address is not in the file is removed (`status = 'removed'`, the row is kept).

**Columns.** A column absent from the file leaves that field alone. A column present with an empty cell clears the field for that row. Nothing is ever inferred from a missing column. Headings are matched to the field `label`s, `Email`, `Email (stored)`, `Status` and existing `x.*` columns by the rules the export writes them with, ignoring case and surrounding spaces. A `GitHub (linked)` column is recognized and never written, with a warning saying so. There are no legacy aliases. A heading that names nothing is a warning naming it, and its values are not written, so a typo can never create a field. Two headings that read as the same field are an error. The page states these rules above the file picker. A field the file changes is stored in the bag its schema visibility names; every field it does not change keeps its value and stays in the bag it is in, so an import never moves an untouched field between `data` and `private_data`. Structured values compare by their JSON with keys sorted, so jsonb's own key order is never a change.

**Links.** A `links` column holds `site:handle` pairs separated by spaces, as the export writes them. Each pair goes through the check a profile save applies, so a pasted profile address becomes its handle, and a pair naming a site the field does not offer, a handle the site refuses, a pair with no `:`, a second pair for one site, or a cell written as `json:` leaves that row out of the import, listed under **Not imported**, while every other row still applies. A blank cell is no value, and an empty stored list never exists, since a save that removes every row removes the key.

**Values pass the same checks as an edit.** Every value an import submits goes through `validatePatch`, the check a profile save runs, as the system writer with private fields allowed: a url field goes through `checkProfileUrl`, a checkbox takes `TRUE`/`FALSE` (or another spelling every reader agrees on: `yes`, `no`, `1`, `0`, `x`, `on`, `checked`), a `links` field takes `site:handle` pairs, and every other field takes text, so a `json:` object, number or boolean in a text field is refused. The avatar-role field (the photo, which only the upload writes) and retired fields are never writable from an import: the preview warns by name about a column heading one, whatever its cells hold, and a cell that would change one refuses its row. A row that fails is not imported: the preview lists it under **Not imported** with its row, column and reason, Apply leaves it out (in replace mode that member is neither changed nor removed), and every other row still applies. `scripts/import-members.ts` prints the same rows as `skip`. Every field an import may write, existing `x.*` columns included, is checked whenever its column is present, whether or not the cell matches what is stored, so a refused value never rides along beside an edit that applies: an unmodified export refuses the rows of members holding a value a save would refuse today, such as a stored url from before the check or a list in an `x.*` column, and leaves them as they are. An `x.*` column is checked as private text. The photo and retired fields are the only exception: no import writes them, so an unchanged value there is carried, not checked. A column absent from the file is never checked, and its stored value stays as it is. A `json:` cell that is not valid JSON is a row error too.

**What makes a file invalid.** Nothing is applied, and the page lists every problem with its spreadsheet row (and file line, where a multiline cell makes them differ):

- an `Email` cell that is blank or not an address, or the same address twice (compared ignoring case and surrounding spaces). A row of separators only is a blank `Email`. A line with nothing on it is skipped only when the file has more than one column; in an `Email`-only file it is what a blanked cell saves as, so it is a blank `Email` too;
- no `Email` column;
- a row with fewer cells than the heading row, or extra non-empty cells;
- a `Status` other than `active` or `removed`, or `removed` for an address the directory does not have;
- more than 10,000 rows or 4 MB. The size is checked from `Content-Length` before the body is read, then from the file's size, then from the bytes.

**Encodings and separators.** UTF-8 with or without a BOM, and UTF-16 either way round (Excel's "Unicode Text"). Anything else, such as a Windows code-page "CSV", is refused with a pointer to "CSV UTF-8" rather than guessed at. The separator is whichever of comma, semicolon or tab the heading row uses most, outside quotes; European Excel separates with `;`. The parser is `csv-core.ts`, the same one the export writes through, so a full export imported in replace mode is a zero-row diff, formula-guard apostrophes included; a row holding a value a save would refuse is listed under **Not imported** and left as it is.

**Preview, then apply.** The upload parses, validates and diffs against the roster, and stores the plan (the parsed rows) in `member_import_plan` with a SHA-256 digest of the diff, including the membership status of each member it edits, since the page explains an edit to a removed member as staying removed. The rows are stored as one jsonb string holding their JSON text, because a jsonb array would reorder keys and rewrite numbers such as `1e2` as `100`, and apply would then hash different values. The page shows added, changed (field by field, before and after), removed and unchanged. Apply takes the roster lock, reloads the plan, recomputes the diff against the roster as it now is, and refuses unless the digest matches the one on the page, so the admin confirms the change they read. A plan is bound to the admin who made it, deleted once applied, and expires after an hour; expired plans are deleted on the next preview. It holds private columns, which is why it is not kept.

**The lock.** The apply's first statement is the member write path's group lock, `GROUP_LOCK_SQL` in `src/lib/server/member-write-core.ts`. Every other member write (profile save, avatar, approval, sign-in bind, removal, purge) takes the same exclusive key first, so an import never interleaves with any of them, including an approval creating a member the apply's row locks cannot see. The import's inserts, updates and removals live in that module too, and take the lock token `lockGroupIn` returns rather than a bare client. Being transaction-scoped, the lock releases on commit, rollback or a dropped connection; there is no run-state row to clear.

**Removal guard rails**, against the active roster before the import:

| Removals                                     | What happens                                     |
| -------------------------------------------- | ------------------------------------------------ |
| none                                         | apply                                            |
| up to `IMPORT_CONFIRM_REMOVALS_PERCENT` (10) | apply; the button is the confirmation            |
| above that, up to half                       | the admin types the number of removals           |
| more than half                               | refused in the browser, no override; script only |
| a file with no member rows, group not empty  | refused in both modes, browser and script        |

`IMPORT_CONFIRM_REMOVALS_PERCENT` takes a whole number from 0 to 50. Anything else switches the import off with an error naming the variable, rather than falling back to a looser value. Removal is one statement, the set difference `email <> ALL (<the file's addresses>)` plus the rows marked `removed`, and the transaction rolls back if it matches any member the preview did not show.

**Audit.** One `data` row per import, `members.import`, with the mode, the counts and the digest, plus one row per member touched: `member.import-added`, `member.import-updated` (the changed fields only) and `member.import-removed` (with `via`: `absent` or `status`). All share the import's `run_id`, which the audit page folds into one block. Values are recorded in the export's cell notation, so a change from `json:true` to the text `true` shows as one. Private fields record `<set>`/`<empty>` as every other audited change does.

**The script**, for what the browser refuses. `scripts/import-members.ts` runs the same parser and writes in one transaction under the same lock, as actor `cli:import-members`. It is a dry run unless `--apply` is given, and any removal needs its exact count:

```bash
pnpm import-members example roster.csv --replace
deploy/run.sh import-members example - --replace --apply --confirm-removals 412 < roster.csv
```

`-` reads the file from stdin, which is how it reaches the container `deploy/run.sh` starts. The script takes files up to 32 MB and any row count.

## Audit trail

Every change the app makes to Postgres is recorded in one table, `audit_event`: who did it (`actor_subject`, `actor_email`), to whom (`target_email`, `target_subject`, `target_id`), in which community (`group_id`, plus `group_slug` copied beside it), what changed (`before`, `after`), anything else worth keeping (`meta`), and a `run_id` tying together the rows of one bulk action. Group admins read it at `/admin/audit`, filtered by category and target email; rows sharing a `run_id` fold into one entry.

Profile edits and deletions write Postgres alone and record themselves here, on the same transaction as the change: if the audit row cannot be written, the save or deletion rolls back and the member is left as it was, able to retry. The best-effort cleanup after a deletion (avatar, sessions) runs after the commit and is not itself audited.

### What is recorded

| Action                                | Category     | Recorded by                                                  |
| ------------------------------------- | ------------ | ------------------------------------------------------------ |
| `landing.updated`                     | `content`    | `/admin/landing`, text clipped to 2,000                      |
| `showcase.updated`                    | `content`    | `/admin/landing`, all three settings before and after        |
| `member.updated`                      | `data`       | profile edit, the changed fields only                        |
| `member.email-changed`                | `authz`      | sign-in email change, one row per group                      |
| `member.email-reverted`               | `authz`      | its undo link, one row per group                             |
| `member.username-released`            | `data`       | an admin releasing a retired username                        |
| `member.github-connected`             | `authz`      | GitHub linking, the login in `after`                         |
| `member.github-reconnected`           | `authz`      | GitHub linking, old and new login                            |
| `member.github-disconnected`          | `authz`      | GitHub linking, the login in `before`                        |
| `member.avatar-replaced`              | `data`       | a photo upload, by the member or an admin                    |
| `member.avatar-removed`               | `data`       | a photo removal, by the member or an admin                   |
| `member.deleted`                      | `membership` | profile deletion, target id is the member's id               |
| `member.removal-completed`            | `membership` | a deletion's photo and session cleanup finishing             |
| `member.created`                      | `membership` | a request approval or a dev persona, with the new values     |
| `member.identity-bound`               | `authz`      | a member's first sign-in binding their subject               |
| `group-admin.granted`                 | `authz`      | `/admin/access`, the role granted in `meta`                  |
| `group-admin.role-changed`            | `authz`      | `/admin/access`, the new role and the old (`from`) in `meta` |
| `group-admin.revoked`                 | `authz`      | `/admin/access`, the role it held in `meta`                  |
| `members.export-private`              | `data`       | a `?private=1` [export](#roster-export)                      |
| `members.import`                      | `data`       | an [import](#roster-import), one row per run                 |
| `member.import-added`                 | `data`       | an import, per member added                                  |
| `member.import-updated`               | `data`       | an import, per member changed                                |
| `member.import-removed`               | `data`       | an import, per member removed                                |
| `request.submitted`                   | `membership` | `/request`, with the submitted values                        |
| `request.approved`                    | `authz`      | `/admin/requests` or the API, target id is the request's id  |
| `request.denied`                      | `authz`      | `/admin/requests` or the API, with the reason if given       |
| `api-token.created`                   | `authz`      | `/admin/api-tokens`, the token's name and scopes in `meta`   |
| `api-token.revoked`                   | `authz`      | `/admin/api-tokens`, the token's name and scopes in `meta`   |
| `repo-access.invited`                 | `authz`      | repo access, an invitation sent                              |
| `repo-access.accepted`                | `authz`      | repo access, an acceptance seen                              |
| `repo-access.revoked`                 | `authz`      | repo access, a collaborator removed or invitation canceled   |
| `repo-access.revoke-skipped`          | `authz`      | repo access, access someone else raised since                |
| `repo-access.invite-hit-collaborator` | `authz`      | repo access, GitHub found the invitee already on the repo    |
| `repo-access.invite-misdirected`      | `authz`      | repo access, an invitation that reached another id, canceled |
| `repo-access.refused`                 | `authz`      | repo access, a run refused on a personal repository          |
| `repo-access.sync-failed`             | `authz`      | repo access, a run that failed, with the reason              |
| `repo-access.requested`               | `authz`      | repo access, a member's request                              |
| `repo-access.request-canceled`        | `authz`      | repo access, a waiting request withdrawn                     |
| `repo-access.given-up`                | `authz`      | repo access, an approval its member gave up                  |
| `repo-access.approved`                | `authz`      | repo access, a request approved, by an admin or the mode     |
| `repo-access.denied`                  | `authz`      | repo access, a request denied, with the reason               |
| `repo-access.removed`                 | `authz`      | repo access, an approval an admin removed                    |
| `repo-access.request-dropped`         | `authz`      | repo access, a request a link change or block dropped        |
| `repo-access.mode-changed`            | `authz`      | repo access, the mode, old and new                           |
| `repo-access.blocked`                 | `authz`      | repo access, a member or GitHub account blocked              |
| `repo-access.unblocked`               | `authz`      | repo access, a block lifted                                  |

A write made through the [API](#api) names the token as actor: `actor_subject` is `token:<token id>` and `meta.tokenName` is the name the admin gave it.

A new subsystem adds an action string, never a column. `category` exists only to choose a retention window.

### Transactional and best-effort writes

`auditIn(client, entry)` writes on the caller's transaction and throws, so a change and its record commit together or neither does. Every Postgres mutation uses it. Neither entry point wraps a call to an external service, because no transaction can span one.

`audit(entry)` is best-effort: it catches everything, including a failure to build the connection pool, and logs `audit.write-failed`. It is for observations with no transaction to join, and it can never fail a request. No flow calls it yet.

`audit-core.ts` holds the statement, the redaction and the prune with no SvelteKit imports, so scripts write and prune through it directly (`scripts/export-members.ts`, `scripts/prune-audit.ts`). `audit.ts` binds it to `$env` and the app's pool.

### Private fields

A field marked private on the edit form (phone, postal address, sizes) records that it changed and whether it is now set, `<set>` or `<empty>`, never the value, and its name goes in `meta.redacted`. Recording the value would make a second copy of the most sensitive data in the system, on a different retention clock, behind a different access path, and it would outlive the member row.

`AUDIT_RECORD_PRIVATE_VALUES=true` records the values instead. It is off by default and logs `audit.private-values.ENABLED` at error level on every boot while it is on, whether or not the retention settings parse. Leave it off unless you are debugging at that moment.

`before`, `after` and `meta` also pass through the logger's scrubber (`src/lib/server/redact.ts`), so a credential under a denied key, and an address anywhere in any string, is digested exactly as it would be in a log line. A value's `toJSON` runs inside the scrubber and its result is scrubbed, so the stored JSON holds no hook that could hand back a raw value. The one value it leaves alone is a `<set>` or `<empty>` marker under a field `meta.redacted` names, so clearing the private `email` field reads as cleared rather than as two digests. A raw value under that name is still digested.

### Retention

| Setting                      | Default | Applies to                                |
| ---------------------------- | ------- | ----------------------------------------- |
| `AUDIT_RETENTION_DAYS`       | 90      | `content`, `data`, `membership`, `system` |
| `AUDIT_RETENTION_DAYS_AUTHZ` | 365     | `authz`                                   |

`0` keeps that half forever. Authorization events outlive the rest because "who granted this person access, and when" is what an incident turns on.

The app prunes itself: a timer started at boot, beside the schema step in `hooks.server.ts`, runs about five to ten minutes after start and then about every six hours, with jitter. `pg_try_advisory_lock` makes one replica do the work and the rest skip. Each pass deletes in batches of 1,000 so a first prune on a large table never holds a long transaction. The prune is not itself audited; it logs `audit.prune.done`. An invalid retention value logs `audit.config-invalid` and the timer does not start, so nothing is pruned until the value is fixed.

A cron job was rejected as the primary mechanism: an operator who never wires it keeps member data forever, and the window is a privacy control. The `prune` compose profile is the escape hatch for a prune now, or for an instance that is stopped rather than idle:

```sh
sudo docker compose --env-file deploy/deploy.env --profile prune run --rm prune
```

### Retention versus erasure

Deleting a member does not cascade to the audit rows, and must not: the row recording the deletion would go with it. `target_id` has no foreign key for that reason, and `group_id` is `ON DELETE SET NULL` for the same reason one level up.

The deletion row also finishes the removal. **Delete profile** commits the member's `DELETE` and its audit row in one transaction, then deletes the stored photo and revokes the member's sessions, which neither the avatar store nor Redis can do inside that transaction (`src/lib/server/member-removal.ts`). The photo and the sessions belong to the person rather than to this membership, so when another group still has a member row for the address or subject, the removal leaves both, the requester's current session included, so a member who removes themselves from one group stays signed in for the others; the removal still completes and writes its completion row. The cleanup asks that question under the same exclusive identity lock an address change takes, which every member insert and address change holds shared, so a membership added in another group while the cleanup runs either commits first and is seen, or waits until the cleanup commits. The action redirects to success only once all three are done and a `member.removal-completed` audit row, carrying the member id and no address, records that. If a step after the commit fails, the action answers 500 and the browser lands on `/removal/<id>`, which sits outside `members/` because the person is no longer a member. An enhanced submit gets there from the edit page's submit handler. A plain form POST gets there from the server: SvelteKit renders the page's layouts after a failed action, and the members layout and the edit page's load both redirect a requester who may finish a still-pending removal of that id to its removal page instead of to `/request` or a 404. The removal page reads the address and subject from the newest `member.deleted` row for the id and repeats every cleanup step, all of them idempotent. Only the deleted member or a group admin can open it. It answers 404, and the edit action's retry answers 404, once a member with the same address or subject exists in the group again, or once a completion row exists for the id: sessions belong to the account rather than the membership, and a finished removal must not revoke a later sign-in by the same address. Each attempt runs its cleanup in one transaction that first takes a per-removal advisory lock, then checks again, under the lock, whether a completion row or a rejoined member now exists, and stops if so: an attempt admitted before another one finished cannot go on to delete a photo or revoke a session that appeared after completion. The same transaction writes the completion row before it touches the avatar store or Redis, so a failed completion write rolls back before anything is revoked, and a cleanup failure rolls the completion row back with it. The requester's own sessions are revoked last, so a failure before that step leaves them signed in and able to retry. A failure after it (the transaction's commit) leaves them signed out of a removal still pending, so the removal page sends every signed-out visitor, for any id, to `/login?callbackUrl=/removal/<id>`; signing in again brings the subject back to it, and the redirect says nothing about whether the id is pending. A pending retry works for as long as the deletion's audit row exists; the completion row shares its `membership` category and so is never pruned first.

That puts retention in direct conflict with a right-to-erasure request. An erased member's address stays in `target_email`, and their non-private field values in `before`/`after`, until the retention window ages the rows out. Resolving that needs a separate operation that nulls the payload while keeping the event, and deciding whether to build it is a policy decision that has not been made. Until it is, whoever answers an erasure request has to say that "erased" means erased from the live database now and from the audit trail within 90 days (365 for authorization events), on top of the 30 days the backups already add.

## Member directory

- **Search** lives in the URL (`?q=`) so results are bookmarkable and server-rendered. One free-form query searches across profile data: Postgres full-text and substring matching over the values in `member.data` (never the keys, never `private_data`), every word required, then any word if nobody matches all of them. Trigram matching on name/city/handle runs only when that finds nobody, to forgive a misspelt name, and the page says the results are close spellings. Results rank a whole-word name match first (a visible part of the name counts even when another part is private), then any other whole-word match, then a substring match, and each tile names up to two visible fields the query matched (`Hobbies: cars`), leaving out the city, which the tile already shows. A field is kept out of search by declaring it private in the field schema, which stores it in `private_data`, or by giving it the role `retired`, which keeps its value where it was and stops showing it; no list of sensitive words decides it. The query is NFKC-normalized and lowercased before it splits into words, and a word with no letter or digit (an emoji, a lone `%`) is dropped; a query left with no words lists everyone and says it had no searchable words. Both sides compare accent-folded and in NFC, so `cafe` finds `Café`, `Zoë` finds `Zoe`, and a value an older import stored decomposed still matches. A query that is a whole place name also finds the members around that place; see [Nearby search](#nearby-search).
- **Field filters** answer a different question from search: `?country=Canada` lists the members whose Country is Canada, and nobody else. A parameter is read only for a field the skin marks `filter: exact` (see [Field filters](skin.md#field-filters)) that is members-visible; any other parameter is ignored and never shown back. The match is the whole stored value (the promoted `city` column for the field that alone feeds it, and the field's own `data` value for every other field, even one that alone feeds `name` or `email`), case-insensitive after NFKC and the same trim the query gets (U+FEFF included), never `ILIKE`, so `?country=United` does not find `United States`, `Georgia` the country does not find a company in Georgia, and `%` or `_` match only themselves. A blank stored value never matches, and a blank parameter is no filter. Filters AND with each other and with `q`, and stay applied through the relaxed and fuzzy passes, so a filter with no match shows nobody rather than a broader list. `?startYear=2012` lists members who started in 2012; `?q=2012` lists members whose tenure spans 2012. Above the results each filter is a chip ("Country: Canada") with a control removing that filter alone and keeping the rest and `q`, the heading reads "Filtered Directory", and the empty state names the filters, in the starred view too. On a profile, a filtered field's value links to its filter, and a City link carries the profile's country (`?city=Portland&country=United%20States`).
- **Stars**: any signed-in user can star members; `?starred=1` narrows the directory to their starred people.
- **Profiles** at `/members/<id-or-username>` render every field the viewer may see, in field-schema order: members-visible fields for any member, private fields (phone, postal address, sizes, and any `x.*` column) for admins only. The bio renders as plain text with its line breaks kept, and the only thing in it that becomes markup is an `https://` URL, which becomes a link opening in a new tab (`rel="nofollow noopener noreferrer ugc"`). The link stops at whitespace, `<`, `>` or `"`, and drops trailing `.,;:!?'` and an unmatched closing `)` or `]`; a URL `new URL()` rejects, or whose host has no dot, stays text. Every other scheme, a bare `www.`, Markdown and HTML stay text (`src/lib/bio-links.ts`). A `links` field renders as one link per stored entry whose site the skin still offers: the site's icon, then the handle as the member wrote it, linking to the address the site's definition builds from it (see [Links](skin.md#links)), with `target="_blank"` and `rel="nofollow noopener noreferrer ugc"` as bio links have, and the site's name for screen readers. An entry whose site is gone, or whose handle no longer passes its site's rules, is kept and not shown. A private `links` field renders the same way, icons and all, in the admins' private section.
- **Avatars**: every profile image is served from `/avatar/<public id>` on our own domain, under a random per-photo uuid rather than an address-derived URL, because the endpoint is public and a hash in the path let anyone confirm a guessed address belongs to a member. Photos come from an upload or from Gravatar, fetched server-side and cached. See [Gravatar caching](#gravatar-caching-proxy) for the cache, its TTL, and the terms it answers to. A photo belongs to the person, not to the group: it is stored once per address, so someone in several groups shows the same photo in each. The person can replace or remove it, and so can a superadmin (`ADMIN_SUBJECTS`). A group admin can only while no other group has a member row for that address, and is refused with `403` otherwise, because any admin can import any address into their own roster. The write asks that question again inside its own transaction, under the group lock and the exclusive identity lock, so a membership in another group cannot be added between the answer and the change. Each upload and removal writes a `member.avatar-replaced` or `member.avatar-removed` audit row (actor, member, group) in the same transaction as the change, on every skin, so a change that cannot be audited is not made.
- **Profile editing** at `/members/<id>/edit` (own profile, or any profile for admins): field edits, affiliation checkboxes, a public-profile opt-in for the [homepage showcase](#homepage-showcase) (which shows the member only while the group's admins have the showcase on), photo upload, and profile deletion (removes the member row with its audit row, then the avatar, then revokes sessions; the last two only when no other group has the address). The form is read from the member row, and every write goes through `src/lib/server/member-write.ts`: one transaction that takes an advisory lock on the group, reads the row by its uuid under `FOR UPDATE`, applies the change and writes it with one `UPDATE` and an audit row. A field name the schema does not know is refused with `400`, and a private field is refused with `403` unless the caller is a group admin or the member. `name` is the first and last name joined on write; `city` is copied to its column. An uploaded photo's URL is stored in the private `bioPic` field by the same path. First login lands here as a "complete your profile" welcome step. The owner also picks a username here; see [Usernames](#usernames). A `links` field shows the saved rows and a **+** control: each row has a site picker (a combobox listing each site's icon beside its name, operable from the keyboard, offering only the sites no other row holds), a value box and a remove control. A pasted profile address becomes its handle when the box loses focus; the server repeats that reduction and its check is the one that decides. Without JavaScript each row is a native select and one blank row adds a link.

### Usernames

A member may choose a username, and their profile then lives at `/members/<username>` instead of `/members/<uuid>`. Nobody is given one: the uuid stays every member's id and default URL, nothing is generated from a name, and the skin's handle field is display text that is never copied into one.

**Rules.** One check, `checkUsername` in `src/lib/server/usernames.ts`, decides for the availability endpoint and the save action alike. A username is 3 to 30 characters and matches `^[a-z0-9]+(-[a-z0-9]+)*$` after surrounding spaces are trimmed and it is lowercased. It must be ASCII: a look-alike letter (Cyrillic `а`, fullwidth `Ａ`, an accented `é`) is refused, not folded to its ASCII twin, because a URL holding one points somewhere other than the name it reads as. It may not be all digits, may not be shaped like a uuid, and may not be reserved. The reserved list is every child route of `src/routes/group/[slug]/members/` (today `usernames`) plus `me`, `new`, `admin`, `api`, `login` and `logout`, words that would pass for someone speaking for the site (`support`, `help`, `moderator`, `mod`, `staff`, `official`, `team`, `admin-team`, `administrator`, `security`, `root`, `system`, `owner` and the plurals `moderators` and `mods`), and whatever the skin adds under [`usernames.reserved`](skin.md#usernames); a test fails when a new route segment there is missing from it. A member already holding a name that became reserved keeps it, but a save that posts it back is refused until they choose another or clear it. The column is citext under a unique index on `(group_id, username)`, so two spellings differing only in case are one name.

**Choosing one.** Only the member sets their own username, from the Username input on their edit page. About 400 ms after the last keystroke the page asks `GET /members/usernames?name=<typed>`, canceling any check still in flight, and shows one status in an `aria-live="polite"` line: available, taken, not allowed (naming the rule that failed), reserved, or already yours. The endpoint is members-only (the directory gate) and limited to 60 checks a minute per session (`429` past that). A limiter Redis cannot reach lets the check through, because the save decides again. The save runs the rule again and changes the username in the same transaction as the rest of the form, under the group's member-write lock, and the unique index has the last word: a name taken between the check and the save returns the form with "that username is taken" (`409`) and saves nothing. A group admin editing someone else gets no input, and a save posting one anyway is refused with `403`. Clearing the field removes the username and retires it. A member's username may change 5 times a day (`USERNAME_CHANGE_MAX` per `USERNAME_CHANGE_WINDOW_S`, counted per member through `rateLimited`, whoever made the change); the sixth save returns the form with "changed too often" (`429`) and saves nothing. Only a save posting a name other than the stored one counts, and it counts before the save's transaction opens, so a save then refused (a taken name, say) has still spent one. Asking Redis inside the transaction would hold the group's member-write lock for as long as Redis takes, stalling every other member write in the group. A save whose name another save changed after this one read it is refused with "changed by another save meanwhile" (`409`), so a rename never commits uncounted. A limiter Redis cannot reach, or one that has not answered in 2 seconds (`USERNAME_LIMIT_WAIT_MS`), lets the change through, because the retired-name cap still bounds what one member can hold.

**Redirects.** The `[id]` segment accepts a uuid, a current username or a retired one, in any case, on the clean URL and under `/group/<slug>/` alike. Only one form is canonical: the username if the member has one, else the uuid. The profile and edit pages answer any other form with `308` to the canonical URL, keeping the sub-route and the query, so `/members/<uuid>` goes to `/members/<username>` and a retired name goes to the current URL, whichever form that is. The star, avatar and passkey endpoints act on either form without redirecting. Every link the app builds (directory tiles and their stars, the profile's Edit and star, the sidebar's Profile and Settings, the edit page's photo and passkey endpoints, the redirect after a save) uses the canonical form. The homepage showcase links by username too, but only on the signed-in `/home` page for a member or admin, the one viewer whose showcase avatars are links: guests on the public landing and signed-in non-members get unlinked avatars and a payload with no username in it. A segment holding any non-ASCII character answers `404` before the lookup, on the profile and every sub-route, because the citext comparison would fold a look-alike such as the Kelvin sign (U+212A) into the ASCII name it imitates. Signed-out requests never reach the lookup: the hooks layer sends every `/members/…` path to `/login` before any query, so an existing name and a missing one get the same redirect. Reached by name, a profile the caller may not edit answers `404` on its edit, avatar and passkey routes whether or not the name exists, so a signed-in stranger cannot test names that way either; by uuid the old `403` stands.

**Retirement.** A name a member gives up, by changing or clearing it, is kept in `member_username_retired` against them. It keeps redirecting to them and no other member can claim it ("taken"). The owner can take it back by saving it again. A member keeps at most `MAX_RETIRED_USERNAMES` (3, in `src/lib/server/member-write-core.ts`) retired names: a rename that would retire a fourth releases their oldest, which then stops redirecting and anyone may claim it; the rename's `member.updated` audit row lists it under `meta.releasedUsernames`. Migration 23 applied the same cap once to names retired before it existed, keeping each member's newest three (a tie on `retired_at` keeps the later name alphabetically) and writing a `member.updated` row per member with `meta.releasedUsernames` and `meta.reason: "retired-username-cap"`. A group admin sees the member's retired names on that member's edit page and can **Release** one, which ends its redirect and lets anyone claim it; the release is audited as `member.username-released`. Deleting the member deletes their retired names with them. A deletion submitted at `/members/<username>/edit` whose photo or session cleanup fails redirects to `/removal/<uuid>` itself, because the name it arrived by is gone and the removal page is keyed by uuid.

### Place picker

A skin field with `options: places` (the default skin's City, see [Places](skin.md#places)) is a type-ahead over every place of 500 people or more, from a [GeoNames](https://www.geonames.org/) snapshot that ships in the repository. As the member types, the field asks `/group/<slug>/places?q=` 200 ms after the last keystroke and lists up to ten places as "Name, Region, Country" (`Paris, Île-de-France, France`), with the keys and ARIA roles of the other filterable lists on the form: arrow keys, Home and End move, Enter picks, Escape closes. The list matches the folded text against every place's name, ASCII name and Latin-script alternate names, exact names first, then names starting with the text, then, only to fill a short list, close spellings, each band largest place first. So `par` offers Paris, France before Paris, Texas, `nyc` offers New York City, and `san francuisco` still finds San Francisco. Two characters are the minimum, counted after folding (`æ` counts as two, a combining accent as none); anything shorter answers an empty list without a query. Suggestions belong to the text they were asked for: typing, picking, Escape or leaving the field drops the list and ignores any answer still on its way, and a picker the page hands another member's city starts over from that city. Under the field, a small "Places: GeoNames" credit links to [geonames.org](https://www.geonames.org/), which the data's CC BY 4.0 license asks for.

**What is stored.** A pick posts the place's id beside the visible label. The save checks the id names a place (refusing one that does not, with nothing written), stores it in `member.place_id`, writes the place's name to the field and the `city` column, and writes the place's country name to the skin's `countries` field, which the form does not show beside a place field. The country is stored where it always was, so country filters, the export and search read it as before. The place's coordinates stay on the server: neither the directory payload nor the profile carries them. The `member.updated` audit row records a changed place under `meta.place` as its before and after ids, except where the place field is private and private-value recording is off, which records `<set>` or `<empty>` in their place, as it does for the field's text.

**Typed text and no JavaScript.** Without JavaScript the field is a plain text input holding the city. A save of text with no pick, from that input or from a member who typed and never picked, links a place only when the text, folded, is the name or an alternate name of exactly one place, or of several of which one is the largest in the member's country; text that still names the member's current place keeps it. Anything else is saved as typed with no place, so a member is never stopped from saving where they live, and the form comes back with a note that the city was saved without a match on the list. Clearing the field clears the city, the place and the country, the `city` column included where an older profile had it with no field behind it; a place id posted beside an empty field is still checked, and stored when it names a place. A save refused for another field's error hands the pick back as the same place, not as its name.

**Imports.** A [roster import](#roster-import) row whose city or country changes is linked again the same way as typed text, from its final city and country together, and the file's text is stored as written. An import does not rewrite the country, so a place the row's country does not name is left unlinked. Members saved before the picker existed are linked by `pnpm geo:backfill` ([Operations](operations.md#place-backfill)).

No request, build or start reaches GeoNames or any other geocoding service, and what a member types is answered from this app's own database: the snapshot changes only through a reviewed commit ([Operations](operations.md#place-snapshot)).

### Nearby search

A directory search whose whole query is a place name also returns the members linked to places around it, so `San Francisco` finds the member in Oakland and `NYC` the one in Jersey City. The query is folded as search folds everything else and compared with every place's name, ASCII name and aliases, so `NYC`, `SF` and `LA` count. With no exact match, a misspelling still names a place when its trigram similarity to one of the place's names is at least 0.5: `san francuisco` searches as `San Francisco` does. At most five places come from a misspelling, closest first; an exact name stands for every place that holds it.

**Whole names only.** An exact match on a name or alias always stands, however small the place or short the name: `san` searches around the places named San and `Bath` around every Bath, Bath, England included. The directory searches as you type, so a query that only begins a place name and equals none (`san fr`, `new y`) names nothing and widens nothing mid-word: a query that begins any place's name is never read as a misspelling, though `new y` scores 0.5 against `new york`.

**Aliases are names, not codes.** A place's aliases are the Latin-script names GeoNames labels with a language, with no label, or as an abbreviation (`abbr`). Rows it labels as codes (airport codes `iata`, `icao` and `faac`, UN/LOCODE `unlc`, postal codes `post`, links `link` and Wikidata ids `wkdt`) never become aliases. So `SFO`, `LAX` and `SAN` name no city, and `los` names the places called Los rather than Lagos, whose airport code it is; `NYC` stays, because GeoNames labels it an abbreviation as well as an airport code.

**Ambiguous names.** A name several places share searches around each of them, each with its own radius: `Springfield` finds members near Springfield, Illinois and near Springfield, Massachusetts.

**Order.** Members the words matched come first, in the order search gives them today. Then members whose place is one the query named, by name. Then the rest, nearest first. Nobody appears twice, and the whole list stops at 200. A place match counts as a match: the any-word and close-spelling passes run only when the words and the place both found nobody, so a place answer is never labeled loosened.

**What is not widened.** A member with no linked place (`member.place_id` null, say text saved with no match on the list) is found by text only, as before. [Field filters](#member-directory) still apply to every member a place search adds, so a filter with no match shows nobody whatever the query names. The query's own restrictions hold the same way: a negated word (`-San Francisco` drops the members whose visible fields hold `San`, and `-volunteer` the ones who ticked Volunteer) and a tenure year (`San Francisco 2010` lists only members whose tenure spans 2010) exclude a member however near they live. A skin whose city field is private gets no nearby search, since the result would answer where a member lives. The directory tile is unchanged: a name, a city, a photo and the fields the words matched, and no coordinate or distance reaches the browser.

**Settings.** Group admins set the radius at `/admin/location` (**Location search** in the admin menu, after Landing page):

- **Include members in nearby cities**, on by default. Off, a place name finds only the members linked to the place itself.
- **Same radius for every city**, the default, at 50 km.
- **Scale by city population**: under 50,000 people, 15 km; under 500,000, 30 km; larger cities, 60 km. Each threshold and radius is editable. A place whose population GeoNames does not know (0) gets the smallest radius.

Every radius is a whole number from 1 to 200 km, the first threshold is above 0 and below the second, and each tier's radius is at least the one below it. A save breaking a rule is refused with the field and the rule named and the typed values kept. A save is one transaction writing the eight settings and a `location.updated` audit row (category `content`) holding all eight before and after; a save that changes nothing writes no audit row, and a failed audit write undoes the save.

**Preview.** The page is one plain form with two buttons, **Preview** and **Save**, and it behaves the same with JavaScript on or off. Below the radius controls sits a City text field. **Preview** posts the whole form to `?/preview`, which saves nothing, resolves the city as a directory search would, and shows the form again with the posted values and one line per place it names, at most five: `San Francisco, California, United States: 827,526 people, 60 km`, or `only members in this city` while nearby cities are off. The radius comes from the values in the form, not the saved ones. A city that names no place gets `No place matches “…”`, and an empty city no line. **Save** posts the same form to `?/save` and saves the values in it, previewed or not; the page then shows the saved values and **Saved**. Pressing Enter in a field submits through **Preview**, the first button, so it never saves. A refused value on either button saves nothing and shows no preview line. The preview city never affects what is saved.

### Gravatar caching (proxy)

Members who never upload a photo often have one at [Gravatar](https://gravatar.com), keyed by their address. The app fetches it **server-side** and re-serves the bytes from `/avatar/<public id>`, so no visitor's browser ever contacts Automattic and no hash of anybody's address appears in a payload or a URL.

That direction is the point. A hotlinked `<img>` announces one member per image to a third party from the browser of whoever loaded the page, and it publishes the roster keyed by a hash that anyone holding a candidate address can confirm by hashing. One unauthenticated homepage load used to make 42 such requests.

| Piece                            | Where                               |
| -------------------------------- | ----------------------------------- |
| Hash + fetch + refresh schedule  | `src/lib/server/gravatar.ts`        |
| Row storage and the upload guard | `src/lib/server/avatars.ts`         |
| Serving, and the refresh trigger | `src/routes/avatar/[id]/+server.ts` |

**`member_avatar.source` says what a row holds.** The column exists because one table now serves two writers and only one of them may be overwritten.

| `source`   | Holds                          | Refreshed                        |
| ---------- | ------------------------------ | -------------------------------- |
| `upload`   | Bytes the member gave us       | **Never.** Their own choice wins |
| `gravatar` | Bytes fetched from Gravatar    | Past the TTL                     |
| `none`     | Nothing. Gravatar answered 404 | Past the TTL                     |

`none` is the negative cache and is not an optimization to skip. Most members have no Gravatar, so without a row recording the absence every render re-asks about all of them.

**Two things trigger a refresh, both tied to a real person.**

| Trigger                                  | Covers                                           |
| ---------------------------------------- | ------------------------------------------------ |
| A request for `/avatar/<public id>`      | Anyone actually being displayed on a page        |
| A member completing a magic-link sign-in | The member's own photo, the moment they are back |

The sign-in refresh exists because someone who has just changed their Gravatar should not wait out a seven-day TTL to see it. It refreshes an existing row and never creates one: anyone with an inbox can complete a magic link, and minting a Gravatar lookup for a stranger the app displays nowhere is a fetch on behalf of nobody.

**No request ever waits on Gravatar.** A row past its TTL is refreshed in the background and the handler serves whatever it already holds. A cold row 404s, which renders the initials disc, and the photo appears on the next load. `Gravatar.svelte` already paints the disc first and paints a photo over it, so the cold state is the designed one rather than a blank circle.

Refreshes are conditional. The stored `last_modified` goes back out as `If-Modified-Since`, and Gravatar answers `304` with an empty body when nothing changed; only `fetched_at` moves, so `updated_at` stays put and the browser ETag built from it does not churn. They send no `ETag`, so this is the only conditional they honor.

**The hash is sha256.** Gravatar's spec says "Don't use MD5!", and the weaker digest is also what makes confirming a guessed address cheap. `member_avatar` is still keyed by `md5(email)`: that one is an internal storage key, never leaves the server, and re-keying the table would rewrite every primary key to gain nothing. `gravatarHash` (sha256) lives in `src/lib/server/gravatar.ts` and `emailMd5` (storage) in `src/lib/server/avatars.ts`. They are separate on purpose.

#### Terms this has to answer to

Automattic's [API Terms of Use](https://developer.wordpress.com/guidelines/) cover the Gravatar API by name and permit the cache in writing: "Your app may cache or store WordPress.com content or data—but please refresh any data that you store at reasonable intervals." Four conditions come with it.

| Condition                           | How it is met                                          |
| ----------------------------------- | ------------------------------------------------------ |
| Refresh at a reasonable interval    | `TTL_MS`, 7 days                                       |
| Say what the app stores and retains | Copy under the photo picker on `/members/<id>/edit`    |
| Name Gravatar, with a link          | Same place. Text and a link, never their logo          |
| No excessive calls                  | 4 concurrent max; conditional refreshes; misses cached |
| Fetch for active users only         | A real image request, or the member's own sign-in      |

Gravatar serves `cache-control: max-age=300`, and the app deliberately overrides it. Honoring five minutes literally would re-ask about every member roughly 2,000 times a week, which is the excessive-calls clause. Their header is tuned for a browser holding one avatar, not a cache holding a roster.

The attribution is text plus a link because §3 bars using the Automattic or WordPress marks "without the express written consent and approval of Automattic". Naming the service is required; shipping their logo is not allowed.

## Routes

Clean URLs shown; each group page also exists at `/group/<slug>/…` (see [Clean URLs](#clean-urls-single-tenant-reroute)).

| Route                                      | Access                                 | Purpose                                                                                                                |
| ------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `/`                                        | public                                 | community landing page (Markdown)                                                                                      |
| `/home`                                    | signed-in                              | the landing splash, viewable after sign-in                                                                             |
| `/manifesto`                               | public                                 | Manifesto, from the skin's copy                                                                                        |
| `/code-of-conduct`                         | public                                 | Code of Conduct, from the skin's copy                                                                                  |
| `/privacy`                                 | public                                 | Privacy notice, from the skin's copy                                                                                   |
| `/login`                                   | public                                 | magic-link email form                                                                                                  |
| `/auth/magic`                              | public                                 | confirm the link (POST) or request a new one                                                                           |
| `/auth/passkey`                            | public, rate-limited                   | passkey sign-in options and verify (POST)                                                                              |
| `/auth/email`                              | public                                 | confirm or undo a sign-in email change (POST)                                                                          |
| `/logout`                                  | signed-in                              | clear session (POST only)                                                                                              |
| `/request`                                 | signed-in non-member                   | membership request form                                                                                                |
| `/join`                                    | guest                                  | the steps to join and an email form that starts sign-in; a signed-in visitor is redirected                             |
| `/auth/magic/send`                         | public, rate-limited                   | send a sign-in link (POST)                                                                                             |
| `/members`                                 | member / admin                         | searchable directory; `?q=` searches, `?<key>=` filters on each `filter: exact` field, `?starred=1` narrows to stars   |
| `/members/<id-or-username>`                | member / admin                         | profile page, at the uuid or the member's username; the non-canonical form answers `308` (see [Usernames](#usernames)) |
| `/members/<id-or-username>/edit`           | profile owner / admin                  | edit or delete the profile, choose a username                                                                          |
| `/members/<id-or-username>/passkeys`       | profile owner                          | list, register (POST) and remove (DELETE) passkeys                                                                     |
| `/members/<id-or-username>/email`          | profile owner                          | request a sign-in email change (POST)                                                                                  |
| `/members/<id-or-username>/github/connect` | profile owner, rate-limited            | start the GitHub link flow (POST); 404 unless the skin sets `github_link`                                              |
| `/members/<id>/github/callback`            | profile owner                          | GitHub's return from the link flow; 404 unless the skin sets `github_link`                                             |
| `/members/<id>/star`                       | member / admin                         | star (POST) or unstar (DELETE) a member                                                                                |
| `/members/<id>/avatar`                     | profile owner / admin                  | upload (POST) or remove (DELETE) a photo                                                                               |
| `/removal/<id>`                            | the deleted member / admin             | finish a deletion's cleanup                                                                                            |
| `/members/usernames`                       | member / admin, rate-limited           | username availability check (GET `?name=`)                                                                             |
| `/group/<slug>/places`                     | member / admin                         | place picker suggestions (GET `?q=`), at most ten `{ id, label }`; see [Place picker](#place-picker)                   |
| `/admin`                                   | group admin                            | member count, roster export links                                                                                      |
| `/admin/landing`                           | group admin                            | landing-page Markdown editor and member showcase settings                                                              |
| `/admin/requests`                          | group admin                            | review membership requests (approve / deny)                                                                            |
| `/admin/audit`                             | group admin                            | the audit trail (read-only)                                                                                            |
| `/admin/export`                            | group admin                            | the roster as CSV (see "Roster export")                                                                                |
| `/admin/import`                            | group admin                            | roster import from CSV, previewed before it applies (see "Roster import")                                              |
| `/admin/access`                            | group admin                            | grant and revoke group admins                                                                                          |
| `/admin/api-tokens`                        | group admin                            | mint and revoke API tokens (see [API](#api))                                                                           |
| `/admin/repo-access`                       | group admin of the `repo_access.group` | repo access mode, requests and blocks; 404 in any other group                                                          |
| `/avatar/[id]`                             | public, rate-limited                   | avatar image (random per-photo id)                                                                                     |
| `/healthz`                                 | public                                 | health check                                                                                                           |
| `/api/v1/groups/<slug>/…`                  | bearer token, rate-limited             | member directory and request queue for scripts; see [API](#api)                                                        |

## Mail

Seven messages leave this app (the sign-in link, the membership-request notice, the approval mail, the confirmation and notice of a sign-in email change, and the [repo access](#repo-access) request notice and sync-failure notice to `NOTIFY_ADMIN_ADDRESS`) and all seven take one path:

```text
src/lib/server/email.ts     composes subject + bodies + recipients
  └── mail.ts               picks the transport, owns the From: address
        └── smtp.ts         ESMTP submission to SMTP_HOST, port 587 by default
```

`email.ts` knows nothing about transport and `smtp.ts` knows nothing about content, which is the whole reason the split exists: a new message is one more object, not one more provider integration.

**Why mail is an availability concern here.** Sign-in is a magic link. A message in a spam folder is not a degraded experience, it is a user with no other way in, so anything that touches deliverability on the sending domain is an authentication change.

The transport and its variables are in [configuration](configuration.md#mail); the DNS a sending domain needs is in [operations](operations.md#mail-dns).

### Message shape and encoding

Every message is `multipart/alternative` when it has both representations, and each part goes out **quoted-printable**. `src/lib/server/smtp.ts` builds the MIME itself; there is no library between the composer and the wire.

**Quoted-printable rather than base64 for text parts.** Base64 leaves a `text/*` body opaque to every filter, bounce report and maillog between here and the recipient, which is both unusual for legitimate mail and an obstacle to anything downstream trying to read it. Under quoted-printable the message is words on the wire. RFC 2047 encoded-words in headers still use base64 (`=?UTF-8?B?`), which is a different encoding in a different place and the right one there.

The encoder escapes `=` as `=3D`, emits multi-byte UTF-8 as octets (`Caf=C3=A9`), encodes trailing whitespace before a break as `=20` so a relay stripping it cannot invalidate the DKIM signature, and soft-breaks at 76 octets without ever splitting an `=XX` triplet.

**A leading dot is now reachable.** Quoted-printable preserves `.` at the start of a line, where base64 could never produce one. Unstuffed, that line reads as the end-of-data marker and the rest of the message is lost, so `dotStuff` (RFC 5321 §4.5.2) is doing real work on the DATA write rather than standing by.

**Every message carries `X-Mailer`, and the sign-in mail carries `Reply-To`.** `X-Mailer: lorem-host` is static and version-free: a message stamped by neither `X-Mailer` nor `User-Agent` is an outlier that scoring rules read as a bespoke script, and a version string here would name the deployed release to everyone who receives a message. `Reply-To` on the sign-in mail points at `COMPANY_SUPPORT_EMAIL`, because the person most likely to reply to a sign-in link is one who never requested it. `From:` stays on the signed domain either way, so DMARC alignment is unaffected.

**The sign-in mail carries a plain-text part.** It is written, not derived: the vendored template is 6 KB of table markup around under 300 bytes of prose, so a converter would produce wreckage. Composition lives in `src/lib/server/magic-link-message.ts`, which takes the deployment's base URL and company name as arguments so it holds no `$env` import and stays loadable by a test.

**Three things are stripped from the vendored template at send time**, rather than edited into `magic-link-template.ts`, which carries a "do not hand-edit" notice and must stay byte-for-byte re-renderable from its Maizzle source. A send-time rewrite also survives a re-render, where a hand-edit would be reverted by it.

| Stripped                         | Why                                                                                                                                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 150 × `&#847;` preheader padding | U+034F renders as nothing, so this is 900 bytes of invisible text. A long run of it is what content filters treat as hidden text. The visible preheader sentence is kept         |
| 3 × Google Fonts `<link>`        | The template requests Roboto Slab and no rule applies it: every `font-family` names 'Segoe UI' or the system stack. Three third-party requests for a face the message never uses |
| 1 × `application/ld+json` block  | A schema.org `EmailMessage` annotation. Gmail alone acts on one and only for a registered sender, so it is inert while putting a `<script>` element in a message                 |

All three are pinned by `magic-link-message.test.ts`. For the padding and the annotation that includes a test that fails if the template is re-vendored without them, so a strip cannot quietly become a no-op protecting nothing.

**The font links are the one exception to byte-for-byte.** The vendored copy leaves the three tags out, and its header says so, because the acceptance check for removing the Google API client is a text search of `src/` and `scripts/` for the package name, and the fonts hostname contains it. A re-render from the Maizzle source brings them back; delete them again. The send-time strip still runs and matches a `<link>` to any host that starts with `fonts.`, so a re-render that kept them would still send none, and the tests re-insert three such tags to hold that.

The annotation's `publisher` named the template's author, in a message whose `From:` is this deployment's own domain: structured data disagreeing with the envelope. The skin's optional `mail.credit` line is where a visible credit belongs (see [skins](skin.md#mail)). The block also held two copies of the sign-in URL, so the strip is matched on the `<script>` element rather than on its contents and a test asserts the button's `href` survives it.

This shape was arrived at after a sign-in mail landed in a Gmail spam folder with SPF, DKIM and DMARC all passing. Nothing here is proof of a cause: for a domain with almost no sending history the classifier's judgment is mostly reputation, and it is opaque. These were the parts that were wrong on their own terms.
