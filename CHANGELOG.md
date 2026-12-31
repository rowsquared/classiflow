# Changelog

## Unreleased

The first production release. Everything below is new since the October
`main`, which held the single-team application.

### Added

- **Workspaces.** Each workspace keeps its records, taxonomies, team,
  assignments, AI connection and audit log apart, enforced by database row
  security. Admins rename, archive and reopen workspaces; platform admins
  delete an archived workspace after a count preview and typed-name
  confirmation.
- **Users.** One account per person across workspaces, with a role and
  supervisor in each. Platform admins manage every account at `/users`;
  workspace admins see their own members. Accounts are created with a handed-over
  password or an email invitation, or imported from CSV.
- **Two-factor sign-in for admins.** Platform and workspace admins set up an
  authenticator app (TOTP) with ten one-time backup codes and enter a code at
  every sign-in; there are no trusted devices. Another platform admin resets a
  lost authenticator from the Users page, and `scripts/reset-admin-password.ts
  --reset-two-factor` recovers the last platform admin.
- **Double annotation.** Two people label selected records blind. Matches
  confirm automatically, and a supervisor or admin decides differences on the
  record screen. The queue shows a Double column and per-state filters, and
  progress reports agreement by level (share and Fleiss' kappa), by labeller
  and the top disagreements. An analysis export (pairs, answers, agreement, or
  all three as a ZIP) is available to admins and, for their team, to
  supervisors.
- **Progress dashboard.** Workload, labelling activity and people, filtered by
  period, team or person, with the view kept in the URL.
- **Distribute work.** Split every record matching a queue filter among
  labellers, evenly or by current workload, after a preview.
- **Send to AI from the queue.** Send every record matching a queue filter to
  the synced taxonomies, after a preview that skips active jobs, double
  annotation and existing suggestions.
- **Mail (optional).** Invitations, password links and account notices through
  an n8n webhook, with a retrying outbox.
- The queue remembers its filters and view per account and workspace, and
  `/` returns to the last workspace used.
- Shift+N and Shift+P open the next and previous record on the labeling screen.
- The records export can be prepared for Excel, so accents and other scripts
  display correctly.

### Changed

- Record imports show their validation summary before committing. Deleting an
  import with labelled records requires confirming the labelled-record count.
- AI connections are per workspace: platform admins approve Taxomind services,
  workspace admins connect with their own write-only token. AI jobs are
  admitted fairly across workspaces, use leases so one instance works on each
  job, keep a persisted polling deadline, retry transient failures, and
  validate suggestion paths before storage.
- Participant flags and record flags are independent. In an active double
  round, revised answers can confirm a taxonomy while reports preserve the
  first comparison.
- Invitation resends preserve the previous link when delivery fails. The
  outbox retries definite transient refusals with backoff.
- The queue validates date and level filters. Export errors appear on the page
  before a download starts.
- Bulk skip, closing bulk label with unsubmitted selections, and removing an LLM
  key ask first. An empty queue says why and offers to clear the filters.
- Browser tabs name the page. Sign-in tells a disabled account or a server
  problem apart from a wrong password.
- Replaced AI credentials and LLM keys are erased when their last job ends.
- The container uses separate liveness and database-readiness endpoints and
  runs the server as a least-privilege database role.

### Fixed

- Previous/next no longer stops working after some hundred records in one
  session.
- Taxonomies with more than about 32,000 codes can be replaced from a file.
- Replacing or removing an LLM key is limited to its workspace also where the
  database role bypasses row security.
- LLM options are hidden, and `AI_LLM_METHODS` reaches the Compose container.

### Security and dependencies

- Updated the authentication, web framework, browser test and build
  dependencies, and patched `cross-spawn` (Prisma CLI) and `minimatch` (lint
  tooling); `npm audit` reports no known vulnerabilities.
