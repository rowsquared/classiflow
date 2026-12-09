# Security model

How classiflow decides who may do what. Keep this in step with `lib/api-auth.ts`,
`lib/access.ts` and the integration tests in `tests/integration/`.

## Authentication and sessions

- Credentials sign-in with a username or an email address and a password,
  handled by Better Auth (`lib/auth.ts`, endpoints under `/api/auth/*`).
  Passwords are hashed by Better Auth (scrypt) and stored on the user's
  `credential` row in `Account`, never on `User`. Public sign-up and Better
  Auth's own account-changing endpoints are switched off (`disabledPaths`);
  accounts are created and changed only through `app/api/users`, the
  workspace member API, `POST /api/auth/reset-password` and the password-link
  endpoints below.
- Sessions are **database rows** (`Session`), identified by an HTTP-only
  cookie. Every check reads the session and its user from the database (no
  cookie cache), so:
  - a **deleted** user gets 401 on the next request (their sessions are
    deleted with them);
  - a **demoted or promoted** user is checked against the new role immediately,
    by pages and API alike;
  - an **admin-set password** deletes all of that user's sessions; a
    **self-service password change** deletes all of their other sessions;
  - a **banned** user (Better Auth admin plugin, admins only) cannot sign in and
    loses their sessions;
  - a user who **must reset their password** gets 403 `PASSWORD_RESET_REQUIRED`
    everywhere except `POST /api/auth/reset-password`;
  - an **admin without two-factor sign-in** gets 403 `TWO_FACTOR_SETUP_REQUIRED`
    from every application API and is sent to `/two-factor` by the pages.
- **Two-factor sign-in** (Better Auth two-factor plugin, `lib/two-factor.ts`)
  is required for platform admins and for admins of any workspace they are an
  active member of. After the password, Better Auth deletes the new session
  and asks for a code from an authenticator app (TOTP) or a one-time backup
  code; the session is created only after the code. There are no trusted
  devices (`trustDevice` is refused), so every sign-in needs a code. A
  challenge allows five codes in ten minutes, and ten wrong codes lock the
  account's second step for 15 minutes. The secret and the ten backup codes are
  encrypted with `BETTER_AUTH_SECRET`. Admins cannot switch it off; another
  platform admin resets a lost authenticator on the Users page (which ends the
  account's sessions), or the operator runs
  `scripts/reset-admin-password.ts --reset-two-factor`. Setting it up and
  creating new backup codes both require the password and are audited.
- `proxy.ts` guards **pages** with the same database-backed session (sign-in
  redirect, password-reset redirect, two-factor setup redirect) and sets the Content-Security-Policy. It
  lets every `/api` request through apart from a cross-site check, so every API
  handler starts with `requireSession()` / `requireSession('admin', …)` from
  `lib/api-auth.ts`. Public exceptions: `/api/health`, Better Auth's routes
  under `/api/auth/[...all]` (sign-in, sign-out, session) and the token-gated
  password-link and invitation endpoints (below). The pages `/forgot-password`,
  `/set-password` and `/invitation` work signed out.
- Server pages under `app/` load data through `lib/server/*`, which apply the
  caller's scope the same way the API does; admin pages redirect other roles
  (`lib/server/page-user.ts`).
- Sign-in limits are shared across instances. The defaults are ten attempts per
  trusted client IP per minute and ten attempts per account every 15 minutes.
  Username and email sign-ins share the account's limit. Configure
  `TRUSTED_PROXY_HOPS` for the reverse proxy chain (DEPLOYMENT.md "Reverse proxy").
  Signed-in password changes allow ten attempts per account every 15 minutes.
  The application's counters use `AppRateLimit`; Better Auth maintains its own table.
- Content-Security-Policy is enforced with a per-request nonce for scripts
  (`proxy.ts`); styles allow `'unsafe-inline'` for React style attributes.

## Mail, password links and invitations

Only when mail is configured (ENV_SETUP.md "Email"; `lib/mail/`).

- **Password links** (forgotten password, an admin's "Send password link", and
  the invitation of a new account): a random secret in the URL **fragment**
  (`/set-password#t=…`), so it never reaches a server log, the proxy or a
  `Referer`; only its SHA-256 is stored (`Verification`, `lib/account-links.ts`).
  Opening the page only checks the link (a mail scanner cannot use it up);
  setting the password locks the account row, applies the password policy,
  refuses the current password, deletes every link and session of the account
  and signs nobody in. A link dies when used, after `PASSWORD_RESET_LINK_MINUTES`
  (invitations `INVITATION_LINK_HOURS`), when the password is set or sessions are
  revoked, when the email changes, or when the account is banned.
- **Forgot password** answers the same for every well-formed address and looks
  nothing up during the request (the lookup and the mail run after the
  response), so neither the answer nor its timing reveals accounts. One link
  per account per 15 minutes, across instances. Public endpoints are rate
  limited per client IP in the database (`lib/rate-limit.ts`).
- **New accounts** can be created with an invitation link (no password until
  the person chooses one; signing in fails until then) or a generated temporary
  password sent by mail: generated on the server, kept only in memory until it
  is sent after the account commits, never stored, logged, audited or retried.
- **Workspace invitations** go to an email address, whatever accounts exist, and
  the answer is the same either way: a workspace admin cannot probe for
  accounts. Accepting needs the signed-in account whose email matches, and
  re-checks at that moment that the workspace is active and the inviter is
  still its admin (or a platform admin). Inviting never resets or mails a password. A holder of a valid invitation
  who has no account may choose a name and password at `/api/invitations/setup`;
  the account, membership and invitation acceptance commit together. An existing
  identity must sign in instead and its credentials are never replaced. A resend replaces the link; withdrawing kills it.
- **Changing an email** requires a platform admin. The old address
  gets a notice and open links of the account end. The audit entry holds no
  addresses.
- Mail bodies, links, tokens and passwords never go into `OutgoingMail`, logs,
  audit payloads or error details.

## Workspaces

Everything except accounts lives in a **workspace** (an independently managed
classification exercise): records, imports, taxonomies, labels, suggestions,
comments, assignments, AI jobs and workspace audit entries. A person's role
(`admin`, `supervisor`, `labeller`) and supervisor are per workspace
(`WorkspaceMembership`); one person can be an admin in one workspace and a
labeller in another. Suspended memberships grant nothing.

**Platform admins** (`User.role = admin`) create workspaces, manage accounts
and may enter every workspace, where they act as its admin (authority
`platform`, shown in the UI). Nobody else learns that a workspace exists unless
they are an active member: an inaccessible workspace answers **404**, a
forbidden action in an accessible one **403**.

Isolation is enforced three times:

1. **Composite foreign keys** `(workspaceId, id)`: a label, comment,
   assignment or suggestion can only point at a record and taxonomy of the
   same workspace; assignments point at memberships of that workspace.
2. **Application scope:** handlers under `/api/workspaces/[workspaceId]` run
   through `workspaceRoute()` (`lib/api-auth.ts`) inside `withWorkspace()`
   (`lib/workspace/db.ts`); a query extension adds `workspaceId` to every
   query and insert on workspace tables.
3. **Row-level security** in PostgreSQL: the transaction-local
   `app.workspace_id` decides what the runtime role (`APP_DB_USER`) can read
   and write; without it, workspace tables are empty and unwritable. Covered
   by `tests/integration/db-runtime-role.test.ts`.

A few narrow database functions run as the schema owner, outside row
security, and are granted to the runtime role alone: `app_recoverable_ai_jobs()`
returns the ids and workspaces of AI jobs to recover, `app_admit_ai_jobs()` and
`app_release_ai_leases()` change only AI job status and lease columns,
`app_prune_audit_log()` deletes only audit entries older than a given time
(retention), and `app_search_sentences()`
(queue text search through the trigram indexes, which row security would
otherwise keep from the runtime role) returns ids of records **of the current
transaction's workspace only**, nothing outside a workspace transaction. The
caller loads the records through row security and the record scope as usual.

Archived workspaces are read-only: writes get 409, AI jobs were cancelled
(also at the AI service) when the workspace was archived, and a late AI result
is not stored.

## AI connections

- **Endpoints:** a workspace can only talk to an AI service a platform admin
  approved (`AIEndpoint`); workspace admins choose one, they cannot enter a URL,
  so workspace settings cannot reach arbitrary hosts from the server. Requests
  do not follow redirects. Retired endpoints take no new connections or jobs.
- **Credentials** are per workspace connection version, write-only: sent once
  by a workspace admin, encrypted at rest with AES-256-GCM
  (`lib/ai-credentials.ts`, keys in `AI_CREDENTIALS_KEYS`, bound to their row),
  never returned by an API, written to a log, an audit payload or a job row.
  A replaced version's credential is erased once no job uses it.
- **LLM provider keys** (`AIProviderKey`, `lib/ai-provider-keys.ts`; only with
  `AI_LLM_METHODS` and an endpoint a platform admin allowed for LLM) follow the
  same rules: per workspace, versioned, write-only (only the last four
  characters are shown), encrypted with their own associated data so a
  ciphertext cannot move between the connection and key tables, never logged
  or audited, kept by queued LLM jobs and erased once retired and unused.
  Removing the key turns the workspace's default method back to the trained
  model. LLM suggestions send record text to the LLM provider on the
  workspace's key; the settings page says so before a key is saved.
- **Namespaces:** every request names `<AI_SOURCE_SLUG>--<workspaceId>`, so
  workspaces never train or query the same model at classiflow's end. Whether
  Taxomind enforces that separation for one credential is not verified yet
  (release gate in docs/archive/plans-2026-10/workspace-isolation.md).
- **Jobs** keep the connection version they started with; results are stored
  only for the job's recorded input records, and only while the workspace is
  active. Cross-workspace job functions (recovery, admission, lease release)
  return ids only.

## Record visibility

`lib/access.ts` is the single definition inside a workspace, used by the
queue, stats, record detail, annotations, bulk labels, comments, flags,
assignments, member directory and progress endpoints:

| Workspace role | Records visible | Members visible |
| --- | --- | --- |
| admin (incl. platform admins) | all of the workspace | all |
| supervisor | assigned to their membership or any membership below it in this workspace's tree, at any depth | themselves and that subtree |
| labeller | assigned to their membership | themselves |

**Writes need the same visibility as reads.** Bulk requests are all-or-nothing:
one record outside the caller's scope (including a record of another
workspace, also for admins) rejects the whole request with 403 and changes
nothing.

The supervisor tree is walked breadth-first (the progress reports use a
recursive query with the same rules) with a cycle guard and a depth limit
of 25. The member API refuses supervisor links that would create a cycle,
self-supervision, or a labeller as supervisor. Changes that could remove the
last admin of a workspace (or the last platform admin) are serialised and
refused.

### Double annotation

Double annotation (`lib/server/double-annotation.ts`, rules in
[double-annotation.md](double-annotation.md), "Participation")
narrows what some people may see and do, on top of record visibility.
Participation is sticky: whoever holds a live part in **any** round of a
record (active, completed or stopped) is a participant for that record,
until a manager gives their part back as ordinary work (the `release`
command, only once no round of the record is active; `DoubleTask.releasedAt`,
audited as `double.released`). From then on they see and change the record
like any other record they can see.

| Who | Sees | May write |
| --- | --- | --- |
| A participant (any role) | only their own current answer, comments, flag, status and edit time, also after the round closed; no AI suggestions or other labels; queue tabs, label/editor/date/flag/comment filters apply to their own part; AI filters skip the record | their own answer (each change is a new revision; it never changes the result); skip their part; their own flag; comments |
| A labeller who is not in an active round | nothing: the record is outside their visibility (`sentenceVisibilityFilter`), and starting a round, handing over a part, accepting a single label or stopping removes labellers' assignments to it unless they hold an answered part | — |
| Admin not in the round | both answers, outcome, people (active round) | review decisions, accept single label, stop, hand over a part, give a part back as ordinary work (closed rounds); on a completed round a label save is their new decision |
| Supervisor not in the round | the same, when both labellers are in their subtree | the same; otherwise read-only (a person outside the team needs an admin) |

Nobody reviews a round they label in. Bulk labels and bulk skips refuse a
selection that contains an active round or one of the caller's own parts
(409); bulk flags on own parts set the caller's own flag. The progress
overview's double-annotation figures (agreement included) are null for
labellers. Their workload and completion projection follow their own
submitted answers while a round is active, rather than the agreement status.

Participants see no double-annotation notice, comparison, reviewer state or
task metadata, and their record and queue responses have the same shape as
for ordinary records (`labeling.editableTaxonomies` is null unless the round
requires fewer taxonomies than are active). Their assignment reads show only
themselves. Bulk-action and label-save errors shown to labellers do not
identify double annotation. The export compares a confirmed outcome's
`resultCodes` with the record's labels and reports labels changed outside
the workflow as `single`.

## Access matrix

Paths below are relative to `/api/workspaces/[workspaceId]` unless they start
with `/api/`. `member` = an active member of the workspace (or a platform
admin) with a valid session who does not have to reset their password and,
as an admin, has two-factor sign-in on.
"In scope" = the record is visible under the table above.

| Endpoint | Methods | Who |
| --- | --- | --- |
| `/api/health` | GET | public (DB connectivity only) |
| `/api/auth/[...all]` | * | public (Better Auth: sign-in, sign-out, session; admin-plugin endpoints need the platform admin role). `/two-factor/enable`, `/generate-backup-codes`: signed in, with the password; `/two-factor/verify-totp`, `/verify-backup-code`: the pending sign-in's cookie or a session. Disabling two-factor and email/SMS codes are switched off |
| `/api/auth/reset-password` | POST | signed in, including users who must reset |
| `/api/auth/forgot-password` | POST | public, rate limited; 404 without mail |
| `/api/auth/set-password/check`, `/confirm` | POST | public, rate limited; needs a valid password link |
| `/api/invitations/check` | POST | public, rate limited; needs a valid invitation link |
| `/api/invitations/accept` | POST | signed in as the invited address |
| `/api/system/mail` | GET | platform admin (mail on/off, base URL; no secrets) |
| `/api/workspaces` | GET | signed in; lists only workspaces the caller may enter |
| `/api/workspaces` | POST | platform admin (creates the workspace and its first admin, who must be an enabled account) |
| `/api/workspaces/[workspaceId]` | GET | member |
| `/api/workspaces/[workspaceId]` | PUT (rename, archive, reopen) | workspace admin |
| `/api/workspaces/[workspaceId]` | DELETE | platform admin; archived workspace and exact typed name required |
| `/api/workspaces/[workspaceId]/deletion-preview` | GET | platform admin |
| `/api/user-directory`, `/api/user-directory/[id]`, `/api/user-directory/export` | GET | platform admin: all accounts; workspace admin: members of administered workspaces, only those workspaces' membership details |
| `/api/users`, `/api/users/[id]` | all | platform admin (accounts: platform role, email, temporary password, ban, two-factor reset of another account, delete) |
| `/api/ai-endpoints`, `/api/ai-endpoints/[id]` | GET, POST, PUT (which workspaces may use it), DELETE (retire) | platform admin |
| `/sentences`, `/sentences/stats` | GET | member; results limited to scope |
| `/sentences/[id]` | GET | member; record in scope |
| `/sentences/[id]/annotations`, `/flag` | POST | member; record in scope |
| `/sentences/[id]/comments` | GET, POST, PATCH (resolve) | member; record in scope |
| `/sentences/[id]/comments` | DELETE | record in scope **and** (comment author or admin) |
| `/sentences/bulk-label` | POST | member; **every** record in scope; none in an active double-annotation round and none of the caller's own parts when labelling or skipping |
| `/sentences/double-annotation` | POST (preview with `dryRun`, start) | admin, supervisor; every record in scope and both people in the caller's team |
| `/sentences/[id]/double-annotation` | POST (accept single, stop, hand over, reopen a decision) | admin, supervisor; record in scope, not one of its labellers, both labellers in the caller's team (admins: any) |
| `/sentences/double-annotation/commands` | POST (bulk accept single, stop, hand over, release; `dryRun`) | admin, supervisor; every record in scope; per record the same checks as the single command (records that fail them are skipped and counted) |
| `/sentences/assign` | GET, POST, DELETE | admin, supervisor; every record in scope and every target member in the caller's team |
| `/sentences/assign/distribute` | POST | admin, supervisor; uses queue visibility and active labellers in scope for both preview and confirm, rechecks the plan before writing |
| `/ai-labeling/jobs/from-queue` | POST | admin; preview and confirm use queue visibility and exclude active double rounds and unreleased parts |
| `/sentences/import`, `/imports/[id]` DELETE | POST, DELETE | admin |
| `/imports`, `/taxonomies`, `/taxonomies/active`, `/taxonomies/[key]/nodes` | GET | member |
| `/taxonomies` and `/taxonomies/[key]/*` writes | POST, PUT, DELETE | admin |
| `/users` | GET | admin (all members), supervisor (own team) |
| `/users` | POST | admin (new account + membership; access by handed-over password, invitation link or emailed password); adding an existing account directly: platform admin |
| `/users/import`, `/users/import/[id]`, `/users/import/template` | POST, GET | admin (CSV member import: new accounts; an existing email is added directly by platform admins, invited by workspace admins, restored only when confirmed, unchanged when already a member; profiles and passwords are never changed) |
| `/users/export` | GET | admin (every member of this workspace as CSV; no secrets) |
| `/users/[id]/mail` | POST | password links require a platform admin. Workspace admins may resend a setup invitation to an account that belongs only to their workspace and has never signed in |
| `/invitations`, `/invitations/[id]` | GET, POST, DELETE | admin (invite an email address, resend, withdraw) |
| `/users/[id]` | GET | self, admin, or supervisor of that member |
| `/users/[id]` | PUT, DELETE | workspace admins manage role, supervisor and suspension (DELETE suspends). Name, email and password changes require a platform admin |
| `/export` | GET (`labels=confirmed`, `statusColumns`, `format=details\|pairs\|agreement\|analysis`) | admin: every format; supervisor: the double annotation formats only, for records they can see (their team) except records they hold a part in; re-checked before every page of the stream |
| `/export/summary` | GET | admin; supervisor (counts within the same scope) |
| `/progress/overview`, `/progress/activity` | GET | member; workload and activity in the caller's scope. `personId` / `teamId` narrow it and get 403 when outside the scope (labellers: only themselves, no team) |
| `/progress/people` | GET | admin, supervisor (own subtree); same selector rule. Admins' unrestricted view also lists platform admins who labeled here without a membership |
| `/progress/members` | GET | admin, supervisor; picker search within the caller's scope (names and roles only); a `teamId` outside it is a 403 |
| `/ai-labeling/*`, `/ai-jobs/*`, `/ai-settings`, `/ai-settings/connection`, `/ai-settings/llm-key`, `/audit` | all | admin (credentials and LLM keys write-only) |

## Known gaps

Proposed features are in the [feature backlog](open-items.md#feature-backlog).
Cross-site mutation checks, security headers and the audit trail (DEPLOYMENT.md "Audit log", which
also records refused access) are in place. Still depending on the deployment:
upload size limits, HSTS and login rate limiting at the reverse proxy.

## Users directory and workspace lifecycle

`/users` is the common people page; `/team` and `/accounts` redirect there,
and the former workspace member page redirects with its workspace selected.
Platform admins see all accounts. Workspace admins see people with active or
removed memberships in workspaces they currently administer, including when
they are a labeller elsewhere. Search, totals, detail reads, access chips and
directory exports apply that same scope; other workspaces' names and memberships
are never returned. The "No workspace" filter and exact-email account lookup
are platform-admin-only. Supervisors and labellers cannot use the directory.

A person has
one global identity identified by normalized email, and separate workspace
memberships. Admins edit membership role and supervisor together in the person
editor; removal is confirmed and can unassign open work. Standard users cannot
browse global accounts. New account forms may omit username; a random unique
legacy alias is generated and email sign-in works as before. Adding an existing
active member again is idempotent and never changes their role or password.
Removed memberships must be explicitly restored; their IDs and history remain.
`GET /api/users` filters and pages in the database (`page`, `pageSize` up to
100) and `GET /api/users/[userId]` returns one account, both platform-admin
only. Creating a user with an email in use answers 409 with that account's ID
so the form opens it instead.

Global profile, platform role, disable, password and session controls require
a platform admin in the editor and API. Workspace admins
invite existing people without an account lookup. Without mail, they can create
a new account with a temporary password, but must ask a platform admin to grant
an existing account access. Several grants commit separately and report their
own outcome; retry skips successful grants and reuses the created identity.

Account deletion rejects active workspace memberships, saved annotations,
comments, activity, audit history, imports, AI jobs, double-annotation tasks or
reviews, and assignments. The server checks workspace history through each
workspace's row-security context, with the account locked during deletion.
Disabling preserves all work and revokes sessions. Self-deletion and the
last-platform-admin guard remain.

Workspace deletion is platform-admin-only and requires archival first. It locks
and rechecks the workspace and exact name, deletes workspace-owned rows in one
transaction, and writes a platform `workspace.deleted` audit entry with actual
counts. A failure rolls back every deletion. Accounts, approved AI endpoints,
other workspaces and their data remain. External AI clients are captured before
connection deletion so cancellation can still be attempted after commit;
external namespaces and training data are retained and the confirmation says so.
The deletion table allowlist is checked against the database schema in integration
tests. Rename, archive and reopen also lock and recheck the workspace and commit
their audit entries with the change.

Directory CSV export includes all pages matching its filters. The selected
workspace's member CSV exports every member, including removed access, regardless
of the current table filters; its control explains this scope.

The CSV member import tells a workspace admin whether an email belongs to an
account outside the workspace (the row becomes an invitation), as the import
and the add-member form already did by refusing a used email; it never returns
that account's ID or username to a workspace admin.
