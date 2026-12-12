# Backlog: features after 2.0 — plan

**Focus:** the useful features of the other public forks of `jdickey1/imap-email-mcp` (survey 2026-12-10: aylacullen,
JeremyYowell, brunosousa38, woshihoujinxin), rebuilt on this fork's imapflow base, keeping its safety model: single
validated UIDs, no folder-wide purge, encoded headers, sending and permanent delete opt-in, email treated as untrusted.

**Base:** branch `backlog-v2`, cut from `fix/safety-and-correctness` (PR #1) once PR #1's review is confirmed. It holds
this plan and the specs. Items are **stacked**: B1 branches off `backlog-v2` and opens its PR against it; each later
item branches off the previous item's branch and opens its PR against that branch, once the previous item's review is
confirmed or approved. Nothing is merged without the owner's say-so.

**Size:** 11 items, one PR and one `pi` review each.

| Item | What | Size | From | Spec | Status |
|---|---|---|---|---|---|
| **B1** | CI on GitHub Actions (tests and audit, Node 20 and 22, Linux and Windows) and Dependabot | S | JeremyYowell | [B1](specs/B1-ci-dependabot.md) | To do |
| **B2** | `send_draft`: send a saved draft exactly as written, then remove it from Drafts | S | aylacullen | [B2](specs/B2-send-draft.md) | PR #3 |
| **B3** | Better replies: `reply_all` and a quoted original | S | aylacullen | [B3](specs/B3-reply-all-quote.md) | PR #4 |
| **B4** | Signature file appended to new mail and replies | S | aylacullen | [B4](specs/B4-signature.md) | PR #5 |
| **B5** | Require TLS on STARTTLS connections (SMTP and IMAP) | XS | aylacullen | [B5](specs/B5-require-tls.md) | PR #6 |
| **B6** | Richer listing and search: previews, flags, attachments, starred, any text, all folders | M | aylacullen | [B6](specs/B6-listing-search.md) | PR #7 |
| **B7** | Bulk `mark_email` and `move_email` (a list of UIDs) | S | aylacullen | [B7](specs/B7-bulk-mark-move.md) | PR #8 |
| **B8** | Password from the OS credential store instead of plain-text config | M | aylacullen | [B8](specs/B8-credential-store.md) | PR #9 |
| **B9** | Attachment folder and `download_attachment` (received only) | M | JeremyYowell, woshihoujinxin, aylacullen | [B9](specs/B9-attachment-folder-download.md) | PR #10 |
| **B10** | Attachments on drafts and sends, from the outbox folder only | M | aylacullen, JeremyYowell | [B10](specs/B10-attachments-outbox.md) | PR #11 |
| **B11** | Provider compatibility: IMAP ID (163.com), Proton Mail Bridge | S | woshihoujinxin, aylacullen | [B11](specs/B11-provider-compat.md) | PR #13 |

Status: each item's build stage sets its own cell to `PR #<n>` when it opens the PR (the stage brief); no stage changes another item's row.

## Suggested order

As listed. B1 first so every later PR has a CI result. B2 completes the draft → review → send loop that the safety
model relies on, before anything adds more sending. B6 adds the attachment detection that B9 reuses. B9 builds the
folder that B10 attaches from; B10, the riskiest, comes last but one.

## Decisions

| # | Date | Decision |
|---|---|---|
| D1 | 2026-12-10, changed 2026-12-11 | The owner: one spec and one `pi` review per feature. Nits follow webspider_cms's `code-reviews.md`: the first review's nits are fixed. After a fix check, only a defect or a failing gate gets code. Every other finding is recorded in one line under `Leftover nits (fix check N)` in the spec's review section and posted as "recorded". The **leftover nits sweep** after the last item fixes them all. At most five fix checks; then the run stops and asks the owner (`OPEN_AFTER_FIVE`). (On 2026-12-10 nits were to be fixed until a fix check found none; PR #1 ran 16 fix checks that way, with only text and test-helper nits after check 7, so the owner went back to the webspider rule.) |
| D2 | 2026-12-10 | The owner: the webspider_cms backlog rules apply (`.claude/rules/backlog-run.md`, `code-reviews.md`, `docs/backlog/AGENT_BRIEF.md`): build stage then review stage, each a fresh agent; each branch off the last approved one; the run continues until every item is done. |
| D3 | 2026-12-10 | The owner: attachments only through one folder, `ATTACHMENT_DIR`, with `outbox/` (may be attached) and `received/` (downloads land here). No tool takes a path. |
| D4 | 2026-12-10 | Delete stays single-message; bulk is only for mark and move. |
| D5 | 2026-12-10 | Every tool that sends exists only with `ALLOW_SEND=true`. |
| D6 | 2026-12-10 | Not in this backlog: HTTP/remote hosting (brunosousa38), permanent delete of anything already in Trash without `ALLOW_PERMANENT_DELETE` (aylacullen). |
| D7 | 2026-12-10 | The version stays `2.0.0` through the run (stacked branches would conflict on it); the release version is set when the owner merges. Each spec's changes go in README's "What changed" section under a "Since 2.0" heading. (D14 sets 2.1.0 at the end of the backlog.) |
| D8 | 2026-12-10 | Stage agents are `general-purpose` (Opus, high effort): webspider_cms's `backlog-builder` and `backlog-reviewer` types are not available in this repo's sessions. |
| D9 | 2026-12-10 | CI runs on GitHub-hosted runners (this repo has no self-hosted runner). After B1, CI is a gate like the tests. |
| D10 | 2026-12-10 | `pi` runs through `C:/Code/webspider_cms/tools/pi_watch.ps1` from this repo's root, with an untracked `tools/pi-reviewer.md` describing this repo's tests. The confirmation email is sent from webspider_cms (`php bin/send-test-mail.php`). |
| D11 | 2026-12-11 | The owner: keep PRs quiet. One comment per review step at most, and no comment per round of nit-only checks: nits found after a fix check go in the one **Review fixes** comment as "recorded". PR #1's 32 comments were cut to 14. |
| D12 | 2026-12-11 | The owner: a reply whose original lists only the user's own addresses in Reply-To/From fails and asks for `to` (B3), instead of being addressed back to the user as in 2.0. An agent that means to reply to someone else must not silently send to the user. |
| D13 | 2026-12-11 | The owner: when SMTP fails after the message data was handed over (a timeout or a dropped connection before the server's reply), `send_email` and `send_draft` report that it is unknown whether the message was sent and to check Sent before retrying, instead of a plain error that invites a retry and a second send. Done in the leftover nits sweep. |
| D14 | 2026-12-11 | The owner: the version stays 2.0.0 through the items, and the end of this backlog is **2.1.0**. The leftover nits sweep PR sets it in `package.json`, `package-lock.json` (`npm version minor --no-git-tag-version`, which also corrects the lock file's stale 1.0.0) and `server.js`'s `VERSION`, adds a test that `VERSION` equals `package.json`'s version, and heads the README "Since 2.0" list as 2.1.0. Once the owner has merged the stack into `main`, Claude creates and pushes the annotated tag `v2.1.0` on that merge commit. |
| D15 | 2026-12-12 | The owner: `update_draft` counts a new body as already signed only when it holds the exact signature block this server writes (from the stored draft's own signature), not any `-- ` line (B4 N1). |
| D16 | 2026-12-12 | The owner: on a filesystem that reports no file ID numbers (inode 0: FAT/exFAT, some network shares), a download whose write fails leaves the partial file and names it in the error; the server never deletes a file it can't prove it created (B9 New-4). |
| D17 | 2026-12-12 | The owner: `SMTP_SAVE_SENT=auto` skips the Sent copy only when the IMAP server's ID name starts with "proton" (case-insensitive, after trimming), not when it merely contains it (B11). |
| D18 | 2026-12-12 | The owner: the hotfix (PR #12, 2.0.1, into main) is merged into the sweep branch from main, keeping the hotfix's `textArg` and `NO_CONTENT_ACCESS`, so the stack lands on main cleanly at 2.1.0. |

## Gate (every item)

- `npm test`: all pass, none skipped (a platform-only test is allowed only where a spec says so).
- `npm audit --omit=dev`: 0 vulnerabilities.
- `node --check` on every changed `.js` file.
- After B1: the PR's CI run is green.
- Every new behaviour has an end-to-end test on both mock layouts (gmail and plain) where the layout matters, and a
  test that would fail without the change.

## Review records

Each spec ends with a `<item> review (PR #<n>)` section: every finding with its outcome (fixed, with the test; or not
changed, and why), per review step.

### PR #1 review (the 2.0 rewrite, before this backlog)

Recorded in PR #1's comments (**pi review**, **Review fixes**, **pi fix check N**). Confirmed at fix check 16 (`36a7307`) on 2026-12-11. The last defect was fixed in `01a41ce` (after fix check 5). Fix checks 6–15 found only wording and test-helper nits, all fixed; their 19 comments were deleted from the PR at the owner's request and replaced by one summary (D11).

Leftover nits from PR #1's last fix check (16) are listed below under `Leftover nits (fix check 16)`, for the sweep.

#### Leftover nits (fix check 16)

- X1 `test/server.test.js` `showArg` (last line): the number/bigint branch isn't cut to 80 code points, so a huge BigInt prints every digit.
- (a) `showArg` string branch: `[...v]` spreads the whole string before the length test; test `v.length > 80` first and spread only `v.slice(0, 160)`.
- (b) `showArg`: the code-point cut can split a grapheme cluster (ZWJ emoji, combining accent); `Intl.Segmenter` would keep it whole.
- (c) `showArg` doc comment: the reason given for the tag branches is wrong for `null` and Symbol; state that `String(v)` is reached only for undefined/number/bigint/boolean.
- (d) `showArg`: `String(-0)` prints `0` and `1e21` prints `1e+21` (lossy; leave unless numbers start mattering).
- Open since fix check 6 (by design, latent): R3's second half, `moveOne` reads only the source mailbox after a refused MOVE.

## Leftover nits sweep (after the last item)

Spec: [SWEEP](specs/SWEEP-leftover-nits.md) · Status: PR #14

One branch off the last approved item, one PR: fix every line under a `Leftover nits` heading (PR #1's above, and each spec's review section), or record why not. It gets the same review: its first review's nits are fixed, and the same rule applies after a fix check.

- D14: set the version to 2.1.0 (package.json, package-lock.json, server.js VERSION, a test that they match, README).
- D13: the "unknown whether sent" error for `send_email` and `send_draft` (with a test that drops the SMTP connection after DATA).

## 2.1.1: fixes from the 2.1.0 security audit and code review

Spec: [R2.1.1](specs/R2.1.1-audit-fixes.md) · Status: PR #16
