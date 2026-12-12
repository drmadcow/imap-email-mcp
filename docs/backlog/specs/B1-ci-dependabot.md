# B1 — CI on GitHub Actions, and Dependabot

## Goal

Every push and PR runs the tests and the dependency audit, on Linux and Windows with Node 20 and 22 (not macOS or
Node 24+: see Out of scope). Dependencies and
the workflow's actions are kept current by Dependabot, so the fork never drifts back to a vulnerable nodemailer.

## Step 0

- Check that `npm test` passes on the base and that `npm ci` works from the committed lock file.
- Check the current major versions of `actions/checkout` and `actions/setup-node` and their latest release commits.

**Step 0 findings (2026-12-11, build):**

- On `backlog-v2` (42a4b36), `npm ci` installs from the committed lock file and `npm test` passes 52 of 52, none
  skipped (Node 22.22.3, Windows). The `test` script is `node --test test/server.test.js`, a plain path, so `cmd.exe`
  needs no glob.
- `npm audit --omit=dev`: 0 vulnerabilities. The full `npm audit` reports 3 moderate advisories, all in the dev-only
  test server `hoodiecrow-imap` (its bundled nodemailer and smtp-server); the fix npm offers is a breaking downgrade of
  `hoodiecrow-imap`. CI audits `--omit=dev` as the spec says, so these don't fail it.
- Latest releases: `actions/checkout` v7.0.1 (`3d3c42e5aac5ba805825da76410c181273ba90b1`), `actions/setup-node` v7.2.0
  (`8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`); both tags point straight at those commits. The workflow pins them.
- Added within the goal: checkout runs with `persist-credentials: false` (no step needs the token after checkout).

## Build

1. `.github/workflows/ci.yml`, workflow name `CI`:
   - Triggers: `push` (all branches) and `pull_request` (all base branches; the backlog's PRs target feature branches,
     not only `main`), plus `workflow_dispatch`.
   - `permissions: contents: read` at the top level. No secrets are used.
   - Job `test`, matrix: `os: [ubuntu-latest, windows-latest]` × `node: [20, 22]`; `fail-fast: false`.
     Job display name `test (${{ matrix.os }}, node ${{ matrix.node }})`.
   - Steps: checkout; setup-node with `cache: npm`; `npm ci`; `npm test`; `npm audit --omit=dev`.
   - Actions pinned to full commit SHAs, with the version in a trailing comment (`# v4.2.2`).
   - `concurrency`: one run per ref, cancelling an older run of the same ref.
   - `timeout-minutes: 10` on the job.
2. `.github/dependabot.yml`:
   - `npm` at `/`, monthly, all updates grouped into one PR (`groups: monthly: patterns: ["*"]`).
   - `github-actions` at `/`, monthly, grouped.
3. README "Development": one line saying CI runs on every push and PR, on Linux and Windows with Node 20 and 22.

## Tests

- The CI run on this PR is green on all four jobs; the PR's test plan links the run.
- Windows + Node 20 proves `npm test` works under `cmd.exe` without a glob (PR #1 review §6.2).
- Dependabot can't be tested from a PR: it reads `dependabot.yml` from the default branch (`main`), and this repo is a
  fork, where version updates stay off until the owner enables them (Settings → Advanced Security → "Dependabot
  version updates" → Enable; "Advanced Security" is the tab's name in GitHub's docs, "Configuring Dependabot version
  updates"). Until then the config is checked by eye; the first monthly PRs after that confirm it. Observed state:
  the Dependabot alerts API answered 403 on 2026-12-11, and on 2026-12-12 `GET /repos/drmadcow/imap-email-mcp/vulnerability-alerts`
  answered 404 (alerts off) and `automated-security-fixes` `{"enabled":false}`.

## Out of scope

- Publishing to npm; release workflows; coverage reports; branch protection (the owner's settings).
- macOS runners and Node 24+: the matrix is the plan's (Linux and Windows, Node 20 as the `engines` floor and 22).
  Widening it is the owner's call.
- A dev-only bump (`hoodiecrow-imap`, `smtp-server`) that breaks the test harness shows as a red Dependabot PR; it is
  not merged, and fixing the harness for it is a backlog item of its own.

## Review

### B1 review (PR #2), step 2

| Finding | Outcome |
|---|---|
| F1 npm group should be `dependency-type: production`, or Dependabot proposes the breaking `hoodiecrow-imap` 2.1.0 | Not changed: wrong. Version updates only raise outdated dependencies to newer releases; `hoodiecrow-imap` 3.3.1 is the installed and latest release (`npm view`, 2026-12-11), so 2.1.0 (a downgrade npm audit offers) is never proposed. The spec wants all updates grouped; dev dependencies are kept current too. |
| F2 the Dependabot half is unverified | Fixed in the spec's Tests: the config takes effect only from `main`, and on a fork only after the owner enables version updates (GitHub docs, "Configuring Dependabot version updates"). Reusing the group name `monthly` in both blocks is fine: groups are configured per ecosystem. |
| F3 CI doesn't enforce "none skipped" | Not changed: the proposed grep wouldn't catch the case it describes (a no-match filter reports `# tests 1`, `# pass 1`), it writes to a `.ci/` folder that doesn't exist, and a skip count can't be a hard CI rule because specs may allow a platform-only skip. A change to the `test` script shows in the diff the review reads. |
| F4 matrix vs the Goal (macOS, Node 24/26) | Fixed (spec): the boundary is stated under Out of scope, and in the Goal since the sweep. (pi's "22 is an EOL line" is wrong: Node 22 is in maintenance until 2027-04-30, per the Node.js release schedule, https://github.com/nodejs/release#release-schedule; the current LTS lines are 24 and 26.) |
| Nit (a) quoted Node versions | Not changed: nothing to fix (pi agrees). |
| Nit (b) PLAN.md status column | Not changed: the Status column is the run's record, updated after a merge, not an item's. |
| Nit (c) README sentence twice | Not changed: each is required by a different rule (D7, Build step 3). |
| §5 two runs per push (push + pull_request) | Not changed: by design, the spec asks for both triggers on all branches. |

#### Leftover nits (fix check 1)

- N1: the deferred items need this heading so the leftover nits sweep finds them: done by this list.
- N2 (`B1-ci-dependabot.md:58`): heading `, step 2` suffix: kept, it is the brief's required form.
- N3 (`:65`): F4's outcome reads "Spec:" rather than "Fixed".
- N4 (`:5`): the Goal says "the platforms the README supports" while Out of scope (`:53`) excludes macOS runners; state the boundary in the Goal.
- N5 (`:65`): cite the Node 22 maintenance end date's source, and say the current LTS lines are 24 and 26.
- N6 (`:62`): a dev-only bump (`hoodiecrow-imap`, `smtp-server`) that breaks the harness would show as a red Dependabot PR; one Out of scope line on handling it.
- N7 (`:46-48`): record the observed state (Dependabot alerts 403, 2026-12-11) and check the Settings tab name ("Advanced Security" per GitHub docs, pi says "Security & Quality").
- N8 (`:67`): PLAN.md doesn't define who updates the Status column; ask the owner.
