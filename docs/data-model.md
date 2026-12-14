# Data model

What the platform stores, where, and which file decides its shape. Postgres holds all of it; Redis holds only short-lived state: sessions, sign-in tokens, passkey challenges, spent GitHub OAuth codes and rate-limit counters, all of which a member recreates by signing in again or waiting out a window.

## Source of truth

**Postgres is the roster, and the only store.** A member row comes from one of two places: an admin approving a membership request, or a roster import.

- **Profile edits** are saved to Postgres through `member-write.ts`.
- **Deleting a profile** removes the member row; the delete fails, with nothing removed, if that does. The avatar and the sessions follow, each best-effort.
- **Bulk edits** are a CSV round trip: see [roster export](features.md#roster-export) and [roster import](features.md#roster-import).

Migration 15 dropped the columns and the table an earlier spreadsheet sync wrote (`group.sheet_id`, `group.sheet_range`, `group.column_map`, `sync_run`, `member.source_row` and `member.synced_at`). A new database creates and drops them in its first migration run.

## Data model

The tables, as `src/lib/server/migrations.ts` leaves them:

- **`group`**: `slug`, `name`, `landing_md`, `status`, `showcase_enabled`, `showcase_max`, `showcase_random`
  - The three `showcase_*` columns are the [homepage showcase](features.md#homepage-showcase) settings (migration 28). `showcase_enabled` (boolean, default `true`) shows or hides the band. `showcase_max` (integer, nullable, checked to be from 1 to 500) is the most members shown, and `NULL`, the default, means no limit. `showcase_random` (boolean, default `false`) picks and orders the members shown at random on each load instead of by name. The defaults reproduce the showcase from before migration 28, so existing groups render as they did.
- **`member`**: `group_id`, `email` (citext, unique per group), `ident_subject`, `name`, `city`, `data`, `private_data`, `status`, `username` (citext, nullable, unique per group), `identity_epoch` (bigint), `github_user_id` (bigint, nullable), `github_login` (text, nullable), `place_id` (integer, nullable), and a generated `search_tsv` (full-text over the values in `data`)
  - `identity_epoch` changes, from the `member_identity_epoch_seq` sequence, on every row of an account each time its sign-in address moves. A sign-in email change link carries the value it was requested under and is refused once it differs. See [sign-in email change](features.md#sign-in-email-change).
  - `github_user_id` and `github_login` are the GitHub account the member proved is theirs through GitHub's OAuth flow, both null until they connect one and both cleared when they disconnect (migration 24). `github_user_id` is GitHub's numeric user id, which survives a rename on GitHub, and is unique per group where set (`member_group_github_user_idx`), so one GitHub account links to one member of a group. `github_login` is the account's login as GitHub reported it at the last connect, used for display and to mark a matching `github` profile link verified; a rename on GitHub shows here only after the member reconnects. No access token is stored. The roster import never writes either column, and the export carries `github_login` alone. See [GitHub linking](features.md#github-linking).
  - `place_id` is the [place](#places) the member picked for a `places` field, a `geo_place.id`, or null (migration 29). The city text stays in `data` and in `city` beside it: the id says which place the text means, so two members who both wrote "Paris" can be told apart, and nearby search can measure from it. It is set by a profile save that picked or resolved a place, by a roster import whose city resolved to one, and by `pnpm geo:backfill`; a save that clears the field or keeps text matching no place sets it null. `ON DELETE SET NULL`: a snapshot reload that drops a place unlinks its members and leaves their text. Indexed (`member_place_idx`). Its coordinates are the place's center and never leave the server: neither the directory nor the profile sends them.
  - `username` is the profile URL name a member chose, null until they choose one; the uuid `id` stays the default URL. See [usernames](features.md#usernames).
  - `data` (jsonb) holds the members-visible profile fields and `private_data` (jsonb) the admin-only ones, both keyed by field key. Search reads `data` and never `private_data`, so where a field is stored is what keeps it out of search.
  - A `links` field's value in `data` (or `private_data`, for a private field) is an ordered list of `{"site": …, "handle": …}` objects, at most one per site, never a URL. The profile builds each address from the site's definition when it renders (see [Links](skin.md#links)), and search reads the handles alone. The generated `search_tsv` cannot see the skin, so it knows a links list by its form (`member_is_links`): a non-empty array whose every element is an object holding exactly a string `site` and `handle`. Any other value, an array of something else included, is searched as its JSON text.
  - `name` and `city` are the typed columns: each joins, with a space, the values of the fields whose `column` names it, in field order (a `givenName` and a `familyName` field, say). Approval sets both; a profile save rebuilds only the columns whose fields it changed, so an edit to Bio leaves a name alone. The parts stay in `data`, since a join is irreversible.
  - The edit form fills a typed column's controls from the typed value only when none of that column's fields is stored, so a stored part is never joined twice on save.
  - Migration 15 dropped `source_row` and `synced_at`, which only the spreadsheet sync wrote, and `visibility`, which had no reader since migration 1. The field's `visibility` in `skin.yaml` is the concept that replaced that column.
- **`group_admin`**: `group_id`, `ident_subject`, `email`, `role`
  - `role` (text, `NOT NULL`, default `admin`, checked by `group_admin_role_check` to be `admin` or `moderator`; migration 30) is the grant's tier. `admin` is a group admin; `moderator` reaches the membership request queue and the directory and nothing else. Every grant that existed before migration 30 took the default and reads as `admin`. A grant written without a role, as `pnpm seed` and migration 11 write them, is an admin grant. See [admin access](features.md#admin-access).
- **`geo_place`**, **`geo_place_name`**, **`geo_snapshot`**: the place gazetteer; see [Places](#places).
- **`repo_grant`**: `github_user_id` (bigint, primary key), `login`, `state` (`invited` or `granted`), `invited_at` (null while the row is only a reservation: written before an invite whose answer is not yet recorded; it becomes a grant only on an invitation GitHub shows this app's bot sent, and is deleted with a `repo-access.grant-unconfirmed` audit row when GitHub shows the account's access with no such invitation), `granted_at` (null until accepted), `repo` (the `owner/name` the grant was made on; a run refuses to act while any row names another repository), `revoked_at` (set only when GitHub completed a revoke and its audit row was written but the row's deletion rolled back; the next run deletes the row without auditing the revoke again, and a revoked row never counts as another repository's grant). One row per collaborator invitation [repo access](features.md#repo-access) made, and only those: the sync revokes an id only when it has a row here, so a collaborator added on GitHub by hand never gets one. A row moves to `granted` when the sync sees the invitation accepted, and is deleted once its revoke succeeds (or when the person's access turns out to be someone else's grant), so a former member's GitHub id is not kept. `login` follows renames as GitHub reports them. Migration 25.
- **`repo_sync`**: one row (`id` is always `true`): `ran_at`, `outcome` (`ok`, `limited` or `failed`) and `detail` of the last repo access run, for the admin page. Migration 25.
- **`repo_access_request`**: one row per member asking for [repo access](features.md#repo-access): `member_id` (primary key, deleted with the member), `id` (new on every request, so an admin's Approve, Deny or Remove access names the request its page showed and is refused once that request is replaced), `github_user_id` (the account the request was made for), `github_login` (that account's login when the request was made, so the audit of the request's deletion names it even after the member has linked another account), `state` (`requested`, `approved` or `denied`), `requested_at`, `decided_at`, `decided_by` (the admin's subject, `system:repo-access` for an approval the mode made, or `system:migration`), `reason` (a denial's, optional), `github_created_at` (the account's creation time on GitHub, read when the request is made; null when that read failed). The sync wants a member only while this row is `approved` for the `github_user_id` the member links now. A disconnect or a link to a different account deletes the row unless it is `denied`, which keeps its date and its 30-day cooldown. Migration 26 wrote an `approved` row, `decided_by` `system:migration`, for every member whose linked id had a `repo_grant`, so no existing access was revoked.
- **`github_block`**: `id`, `group_id`, exactly one of `member_id` or `github_user_id` (a check constraint), `account_id` (the GitHub id the block knew when it was made: the target's id, or the id a blocked member had linked; null for a member who never linked, and never used to match a link), `github_login` (the login at block time, for display), `blocked_by`, `blocked_at`, `reason`. One block per member and one per GitHub id in a group, held by two partial unique indexes. A block keeps the member, or the account, from being linked in the group; making one unlinks every member it matches and deletes their requests. Migration 26.
- **`repo_access_mode`**: one row per group whose admin chose a mode: `group_id` (primary key), `mode` (`automatic` or `confirmed`), `changed_by`, `changed_at`. Without a row the skin's `repo_access.mode` applies. Migration 26.
- **`access_request`**: `group_id`, `email`, `ident_subject`, `name`, `data` (jsonb, keyed like `member.data`, links stored as members' are, and holding private values too, split on approval), `status` (`pending`, `approved` or `denied`), `decided_at`, `decided_by`, `deny_reason`, `created_at`, `updated_at`, and `message`, which nothing reads or writes any more; at most one pending row per address per group
- **`passkey_credential`**: one row per registered [passkey](features.md#passkeys): `id` (bytea primary key, the raw credential id), `member_id` (deleted with the member), `public_key`, `sign_count`, `transports`, `backed_up`, `device_type`, `nickname`, `created_at`, `last_used_at`. Keyed by member, so an email change leaves it alone. Migration 18.
- **`member_avatar`**: uploaded and cached photos, keyed by `email_md5` (not per group: an address owns its avatar), plus a random `public_id` that is the photo's public URL. The md5 is a storage key and never leaves the server.
- **`member_star`**: `(group_id, starrer subject, member_id)`
- **`member_username_retired`**: `(group_id, username, member_id, retired_at)`, keyed on `(group_id, username)`: every username a member gave up, which still redirects to them and which no other member can claim until a group admin releases it or the member's renames push it past the three newest they keep. Deleted with the member. No index spans it and `member.username`; the write path keeps a name out of both at once under the group's member-write lock.
- **`email_revert_grant`**: `id`, `member_ids` (uuid[]), `restore_to`, `epoch`, `expires_at`, `spent_at`: one per confirmed sign-in email change, the authority behind the undo link mailed to the old address. A member row inserted at an address one of the listed rows holds is appended to `member_ids` by the `member_joins_revert_grants` trigger. Spent by its own undo, voided by an undo of an earlier change or by the operator recovery script, and deleted by the next confirmed change once expired.
- **`member_import_plan`**: a roster import's parsed rows between preview and apply, deleted once applied or after an hour
- **`audit_event`**: one row per recorded change, every subsystem; see [audit trail](features.md#audit-trail)
- **`schema_migrations`**: the migration ledger, written by `pnpm migrate` or by the app at boot

Migrations run forward only, inside one transaction per run, under an advisory lock. [Deployment](deployment.md#migrations) covers how they are applied, and [upgrading](upgrading.md) what a release may change.

## Member fields

The fields are defined once, under the `fields` key of the skin's `skin.yaml` ([skins](skin.md) is the format reference): an ordered list of `key`, `label`, `type`, `visibility` (`members` or `private`), an optional `role` and an optional promoted `column`. Code reaches the list as `DEFAULT_FIELD_SCHEMA` in `src/lib/server/field-schema.ts`, which reads the skin selected by `SKIN_DIR`. The label is both the form label and the CSV column heading.

Code finds a field by its `role`, never by key or label: the directory's year filter reads the `tenureStart` and `tenureEnd` fields, the profile groups the `affiliation` fields under "Associated with", and the public homepage reads the `publicProfile` field. A skin must name its members, with one `name` field or with a `givenName` and a `familyName` field; a skin without one of the other roles has that feature off. The edit form, the profile page and the request card all render from this list in its order.

The schema is a reviewed file rather than a database column because it sets the privacy boundary. Visibility applies to a field's promoted column too: the address sits in `member.email`, but a private `email` field is shown to group admins only.

`skin/default` declares six fields:

| Key       | Label   | Stored in | Role   |
| --------- | ------- | --------- | ------ |
| `name`    | Name    | `data`    | `name` |
| `country` | Country | `data`    |        |
| `city`    | City    | `data`    |        |

`city` is a [place](skin.md#places) field and `country` is derived from it; the member's picked place is `member.place_id`.
| `bio` | Bio | `data` | `bio` |
| `phone` | Phone | `private_data` | |
| `links` | Links | `data` | |

**`x.<original header>`** keys hold any imported column the schema does not declare, under its original heading. An undeclared column is stored in `private_data`, because an unreviewed column could hold anything, and the schema loader synthesizes a private definition for each `x.*` key, so admins see it on the profile after every declared field and members never do. Nothing is dropped.

Adding a field is an edit to the skin's `fields`. Renaming a key needs a migration that rewrites the stored data, since stored keys do not follow the schema on their own.

Migration 13 re-keyed one community's rows from spreadsheet headings to field keys and has since lost the table that did it. On any other database it adds `private_data` and rebuilds search; on a database whose `member` or `access_request` rows still hold heading-keyed data it refuses and changes nothing.

Migration 17 installs the `unaccent` extension and `search_unaccent(text)`, an `IMMUTABLE` wrapper that names its dictionary by schema, so an index can be built on it where the stock `STABLE` `unaccent()` cannot back one. Search compares through it and stored values are never rewritten.

Migration 22 dropped `member.linkedin`, the one link the member row carried as a column. Before the drop it moved each member's LinkedIn value (the column, or the `data.linkedin` copy a save wrote when the column was empty) into the skin's `links` field that offers LinkedIn, reduced the way a save reduces a pasted address. A value that is not a LinkedIn profile but is an `https://` address became the member's website link when the field offers one. Anything else is kept as text under `x.linkedin` in `private_data` (in `data` for a request), and `pnpm report-bad-profile-urls` lists each one by member. Search rebuilt its `search_tsv` without the column.

## Places

Migration 29 creates three tables and fills them from `src/lib/server/geo/places.tsv.gz`, the GeoNames `cities500` snapshot vendored in the repository (see [third-party notices](../THIRD_PARTY_NOTICES.md#geonames)). No request, build or start reaches GeoNames: the tables hold what the reviewed file holds, and change only when a later migration loads a later file. [Operations](operations.md#place-snapshot) covers refreshing it.

- **`geo_place`**: one row per place of 500 people or more. `id` (integer primary key, the GeoNames id, stable across snapshots), `name`, `ascii_name`, `country_code` (`char(2)`, ISO 3166), `country_name`, `admin1_name` (the first-level region, such as a state or province; empty where GeoNames names none), `lat` and `lon` (double precision, the place's center), `population` (integer, not null; 0 where GeoNames has no figure).
- **`geo_place_name`**: `place_id` (references `geo_place`), `name_folded`: one row per distinct folded spelling of a place's name, ASCII name and Latin-script alternate names (`NYC`, `SF`, `Lutetia`). Folding is the one member search uses: NFC, lowercase, then `search_unaccent`, so `Zürich` and `zurich` are one row. Three indexes: `place_id` (so deleting a place does not scan every name), `name_folded text_pattern_ops` (exact and prefix match) and `name_folded gin_trgm_ops` (typo match).
- **`geo_snapshot`**: one row (`one` is always `true`): `snapshot_date` (the download date the file's first line names), `places` (the count loaded) and `loaded_at`.

`loadGeoSnapshot(client)` in `src/lib/server/geo/places.ts` does the load, on the caller's transaction. It empties `geo_place_name` and drops its indexes, deletes the places the file no longer holds (whose members' `place_id` the foreign key sets to null), upserts the rest by id, so every member linked to a place the file still holds stays linked, refills the names, rebuilds the indexes on them, and rewrites `geo_snapshot`. Building the indexes once, after the rows are in, keeps the full file to about 10 seconds on the test Postgres.

## Not yet covered

- The field schema is per deployment, not per group: one deployment serves one group.
- No operation erases a member from the audit trail before its retention window ends. [Audit trail](features.md#retention-versus-erasure) states the conflict.
