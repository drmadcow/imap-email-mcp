# SWEEP — Leftover nits sweep, D13 and 2.1.0

## Goal

Close the backlog: merge the 2.0.1 hotfix from `main` into the stack (D18), record and build the owner's decisions
D15–D17, report an SMTP failure after the message data was handed over as "unknown whether it was sent" (D13), set
the version to 2.1.0 (D14), and fix every line under every `Leftover nits` heading (PR #1's in PLAN.md, the
hotfix's, and each `B*.md` spec's), or record why not. One PR against `backlog-v2`.

## Step 0

Checked against the code on `backlog-nits-sweep` (2026-12-12):

- **Merge (D18).** `git merge origin/main` conflicted in `server.js` and `test/server.test.js` (README, package.json
  and the lock file merged cleanly at 2.0.1). Resolved with the hotfix's names: `textArg` on to/cc/bcc/subject/body/html
  (B10's `bodyArg` was the same check and is folded into it), `NO_CONTENT_ACCESS` (was B10's `NO_FILE_ACCESS`),
  `buildRaw` and `sendMessage` exported. `optionalString` stays a presence probe. The hotfix's `sendMessage` built its
  own transport, which would have bypassed B5's `requireTLS`; it now sends through `smtpTransport` and `smtpSend`, so
  `SMTP_REQUIRE_TLS` and the certificate mapping still apply, and `send_draft` uses it too. `searchText` checks the
  type with `textArg`, so a non-text criterion's error is the hotfix's "must be text, not an object". Both suites'
  tests kept (B10's anchored body/html error test follows the hotfix wording).
- **D13.** nodemailer pipes the message stream into the connection only after the server's 354 to DATA
  (`smtp-connection` `send`), so a `stream` plugin that wraps the message stream's `pipe` marks the hand-over. A
  failure after it with no reply code (a timeout, a dropped connection) is "unknown"; a reply refusing the message
  (`responseCode`), a failure before DATA, or our own stream failing (`ESTREAM`, the data never ended) stays a plain
  error. No SMTP timeout setting exists (nodemailer's socket timeout is 10 minutes), so the timeout case shares the
  dropped-connection path and is not staged in a test.
- **D16.** `removeCreated` now returns a sentence for the error naming the file it left, for all three of its
  callers (the write failing, the post-create check failing, the folder changing): the case next to the write.
- **B3 F8** is a real bound, not text: `readMessage` fetches `size` with at most 50 MiB + 1 byte of the source in the
  same FETCH and refuses a larger message; a reply's quote reads at most 2 MiB of the original.

## Decisions applied

D13, D14, D15, D16, D17, D18 (PLAN.md's Decisions; D15–D18 added in this PR as the owner wrote them).

## Work list

Counts: 78 nits; 68 fixed, 10 not changed (reasons below). Line numbers are this branch's.

| # | Source | ID | Change (file:line), or why not | Test |
|---|---|---|---|---|
| 1 | PLAN.md fix check 16 | X1 | `test/server.test.js:296` `showArg` cuts a number or bigint at 80 too (`cut80`) | `test/server.test.js:2009` "showArg cuts strings, numbers and bigints" (10^100n) |
| 2 | PLAN.md fix check 16 | (a) | `test/server.test.js:276` `cut80` segments lazily and stops after 81 segments: a long string is never spread whole | same test (a 1e6-character string) |
| 3 | PLAN.md fix check 16 | (b) | `test/server.test.js:273` cut at 80 grapheme clusters (`Intl.Segmenter`) | same test (ZWJ emoji, combining accent) |
| 4 | PLAN.md fix check 16 | (c) | `test/server.test.js:285` doc comment: `String(v)` is reached only for undefined/number/bigint/boolean; why null, symbol and objects are shown by kind | same test (null, symbol, a throwing toString) |
| 5 | PLAN.md fix check 16 | (d) | `test/server.test.js:296` `-0` shown as `-0`. `1e+21` kept: it is JavaScript's exact notation for that number, not lossy | same test (-0, 1e21) |
| 6 | PLAN.md fix check 16 | R3 second half | Not changed: by design, as PR #1's reviews recorded it (open since fix check 6, latent): after a refused MOVE `moveOne` reads only the source mailbox | — |
| 7 | hotfix (PR #12) | `optionalString` comment | `server.js:342` doc comment: a presence probe, any type; callers check the type | — (comment) |
| 8 | hotfix (PR #12) | `textArg` refusal | `server.js:357` "… must be text, not an object: give it as plain text (a string)" | `test/server.test.js` B10 "a body or html that is not text" (anchored message); the hotfix tests' patterns |
| 9 | hotfix (PR #12) | search criteria caps | Fixed in the merge: `server.js:375` `searchText` (one line, at most 1,000 characters) takes the type check from `textArg` | hotfix's "search_emails refuses a criterion that is not text"; B6's search validation test |
| 10 | hotfix (PR #12) | README 2.0.1 search bullet | `README.md:380` says a null or blank criterion is still ignored and that `unseen_only`/`limit` were lax in 2.0.1; `server.js:2877` (and `list_emails`) `unseen_only` must be a boolean | `test/server.test.js:438` "unseen_only must be true or false" (both tools; the neighbours true and false) |
| 11 | hotfix (PR #12) | B10 rebase names | Fixed in the merge: `NO_CONTENT_ACCESS`, `textArg` on to/cc/bcc/subject in `mailFromArgs` (`server.js:2193`) and `update_draft`'s `pick`/`addr` | hotfix's "refuses a non-text body or html" (update_draft loop over all six fields) |
| 12 | B1 | N1 | Not changed: not applicable now, the heading exists (that list is it) | — |
| 13 | B1 | N2 | Not changed: by design, the brief's required heading form | — |
| 14 | B1 | N3 | `docs/backlog/specs/B1-ci-dependabot.md` F4 row reads "Fixed (spec)" | — (spec) |
| 15 | B1 | N4 | B1 spec Goal states Linux and Windows, Node 20 and 22, and points at Out of scope | — (spec) |
| 16 | B1 | N5 | B1 spec F4 row cites https://github.com/nodejs/release#release-schedule and says the LTS lines are 24 and 26 | — (spec) |
| 17 | B1 | N6 | B1 spec Out of scope: a red dev-only Dependabot PR is not merged; fixing the harness is its own item | — (spec) |
| 18 | B1 | N7 | B1 spec Tests: tab name "Advanced Security" (GitHub docs); observed 403 on 2026-12-11, and on 2026-12-12 `vulnerability-alerts` 404 (off), `automated-security-fixes` `{"enabled":false}` | — (spec) |
| 19 | B1 | N8 | `docs/backlog/PLAN.md` note under the item table: each build stage sets its own Status cell to `PR #<n>` (the stage brief) | — (plan) |
| 20 | B2 | N1 | `README.md:313` "the flagged draft alone doesn't make the result partial (a failed Sent copy still does)" | `test/server.test.js:1974` "a draft only flagged \Deleted is not partial on its own, but is when the Sent copy failed too" |
| 21 | B2 | N2 | `docs/backlog/specs/B2-send-draft.md:42` and `B10-attachments-outbox.md:28` say MiB; the neighbour `B9-attachment-folder-download.md:14` too | — (spec) |
| 22 | B2 | N3 | `server.js:58` `MAX_SEND_MIB` from `MAX_SEND_BYTES`, used in the send_draft description (`:2810`) and every "(25 MiB)" error | the bounds-and-results description test now follows the constant |
| 23 | B2 | N4 | `server.js:2831` send_email/send_draft descriptions and `README.md:218-219` document `accepted`/`rejected` | `test/server.test.js:2201` "list the recipients the SMTP server accepted and rejected" (a 550 at RCPT TO, both tools) |
| 24 | B2 | N5 | `server.js:1809` doc comment: the claim is account + UID (one Drafts folder per account), send_draft against send_draft only, one process | — (comment) |
| 25 | B2 | N6 | Fixed by D13 (`server.js:2308-2355`) | `test/server.test.js:2144` D13 suite |
| 26 | B3 | F8 | `server.js:1695` `MAX_READ_BYTES` (50 MiB): `readMessage` fetches size and at most 50 MiB + 1 byte, refuses more; `server.js:1962` a reply's quote reads at most 2 MiB (`textCut`, `:1994`), marked truncated (`:2068`) | `test/server.test.js:2083` "bounded reads" (a 50 MiB message refused, the FETCH asks `<0.52428801>`; a reply quotes text in the first 2 MiB, marked, and none after) |
| 27 | B3 | N2 | test added | `test/server.test.js:725` create_draft and send_email refuse reply_all/quote_original without reply_to_uid |
| 28 | B3 | N3 | `server.js:2193` doc comment names the required `{ replyAll }` options | — (comment) |
| 29 | B3 | N4 | The wording with and without `reply_all` pinned (exact messages). Whether it should suggest `reply_all` stays the owner's call: not changed | `test/server.test.js:665-675` |
| 30 | B4 | N1 | Fixed by D15: `server.js:2125` `storedSignatureBlocks`, `:2142` `textHasSignature`/`htmlHasSignature`; `README.md:236` | `test/server.test.js:1160` "update_draft (D15)" (a body's own `-- `, HTML `<br>-- <br>`, lines without `-- `, CRLF, a reply after the file changed) |
| 31 | B4 | N2 | Not changed: superseded by D15, which counts only the exact block this server writes (`-- ` and `<br>-- <br>`); README says so | (D15 test) |
| 32 | B4 | F2 | `README.md:236` a new `body` with a kept `html` (or the reverse) can carry two signatures after the file changed | — (doc; behaviour pinned by B4's "a kept part is never signed") |
| 33 | B5 | N1 | `server.js:397` `certificateAdvice`: a certificate failure names `IMAP_TLS_REJECT_UNAUTHORIZED` / `SMTP_TLS_REJECT_UNAUTHORIZED` | `test/server.test.js:2360`, `:2455` (exact advice, IMAP and SMTP) |
| 34 | B5 | N2 | `README.md:126`, `:133`, `.env.example:20`, `:32`: any case and spaces around it allowed | (B5's config test already accepts `' FALSE '`) |
| 35 | B5 | N3 | `test/server.test.js:2471` also matches `/ECONNREFUSED/` | itself |
| 36 | B5 | N4 | `server.js:2293` the SMTP certificate mapping requires `err.command === 'CONN'` | `test/server.test.js:2455` |
| 37 | B6 | N2 | `server.js:2568` get_email/get_draft descriptions and `README.md:225`: without a structure the list is mailparser's, without index/embedded | B6 "without a body structure" test |
| 38 | B6 | N3 | test added | `test/server.test.js:1500` "a folder whose matches use up the scan cap exactly" (red with the skip's `scan.capped = true` removed) |
| 39 | B6 | N4 | `docs/backlog/specs/B6-listing-search.md:95` F6 row: the counts are the pre-fix head's | — (spec) |
| 40 | B6 | N5 | `server.js:1736` no attachment list with `structure: false` | B6 "update_draft does not fetch the body structure" |
| 41 | B6 | M1 | `server.js:1537` `scanned` counts the rows fetched | `test/server.test.js:1850` "a message expunged between the SEARCH and the scan" (red on the old code) |
| 42 | B6 | M3 | `server.js:2592` and `README.md:225`: "only when there are any, `structure_unavailable: <n>`" | description test `test/server.test.js:2566` |
| 43 | B6 | M4 | Not changed: not applicable now (the cited lines moved again; this list cites current ones) | — |
| 44 | B6 | P1 | test added (some FETCH rows lose BODYSTRUCTURE) | `test/server.test.js:1818` "some messages without a structure" |
| 45 | B6 | P2 | `structure_unavailable` absent asserted in the scan-cap test too | `test/server.test.js` scan-cap test |
| 46 | B6 | P3 | Fixed with M3 (the wording now exists) | (M3) |
| 47 | B6 | P4 | `test/server.test.js:1465` failure message | itself |
| 48 | B6 | P5 | Not changed: not applicable, PR #7 merged | — |
| 49 | B7 fix check 1 | `dropOnMove` duplicates `dropOn` | `test/server.test.js:2832` `dropOn` checks the handler exists; the MOVE test uses `dropOn('UID MOVE', …)` | the lost-connection tests |
| 50 | B7 fix check 1 | C1 without `res.partial` | `test/server.test.js:2851` asserts `partial: true` | itself |
| 51 | B7 fix check 1 | 200-entry call | Not changed: noted, no change asked | — |
| 52 | B7 fix check 1 | PR #8 body counts | Not changed: not applicable, PR #8 merged | — |
| 53 | B7 | N3 | `server.js:2693` move_email's description quotes the reason; `README.md:346` troubleshooting entry | description test (B7 schemas) |
| 54 | B7 | N4 | `server.js:2714` mark_email: another error stopping the run is named; `:3143` comment: imapflow reports a refused STORE as false, so a live-connection throw isn't expected (a usable-aware catch would be untestable) | description test |
| 55 | B7 | C9 | `dropOn` records what it dropped; `test/server.test.js:2926` asserts the drop was the `+FLAGS` add | itself |
| 56 | B7 | C10 | `test/server.test.js:2844` `lostWhileMoving` helper, used twice | itself |
| 57 | B8 | N2 | `save-password.ps1` `Write-Utf8Line`: every output line as UTF-8 bytes | `test/credentials.test.js:397` non-ASCII name (red with the old script) |
| 58 | B8 | N3a | Not changed: by design. The script runs `/usr/bin/security` by absolute path so no PATH entry can stand in; a stand-in would need a test-only override in a security tool | — |
| 59 | B8 | N3b | `README.md:168` the foreign-name check runs when the script saves; a later item isn't detected | — (doc) |
| 60 | B8 | exit-3 check | `test/credentials.test.js:87` comment: these lines pin the script text; the behaviour is in the failures table | itself |
| 61 | B8 | N-A | `README.md:160` step 2 points at the printed JSON line | — (doc) |
| 62 | B8 | N-B | test added: control characters in the name | `test/credentials.test.js:397` (Windows only, as the suite) |
| 63 | B8 | N-C | Not changed: no change asked (bash 3.0+ constructs) | — |
| 64 | B9 | New-1 | `server.js:2773` "at most 100 are tried per call" | `test/server.test.js` "saves at most 100 per call" |
| 65 | B9 | New-2 | `server.js:1097` a base64 part over the limit is refused even when the server's part header is empty | `test/server.test.js:3412` (over.bin refused, under.bin still failed) |
| 66 | B9 | New-3 | `server.js:837` `folderChanged(…, { root })`, `:847` `checkFolder` checks ATTACHMENT_DIR first | `test/server.test.js:3344` ATTACHMENT_DIR moved after startup (download and list), then back |
| 67 | B9 | New-4 | Fixed by D16: `server.js:936` `removeCreated` names a file it leaves | `test/server.test.js:3456` (inode 0 write and check failures, a foreign file at the name) |
| 68 | B9 | New-5 | `test/server.test.js:271` `escapeRegExp`, used for the folder and two other patterns | the folder test |
| 69 | B10 | New-1 | `server.js:1330` `attachedList` adds `attached_as` (the real name) when it differs; description and `README.md:265` | `test/server.test.js:4099` (case variant, 8.3 name) |
| 70 | B10 | New-3 | `server.js:1497` `checkMessageSize` doc: why kept parts alone aren't checked | — (comment) |
| 71 | B10 | New-4 | `server.js:1193` `readHandle` doc and the B10 spec R2 row: "a file whose size changes"; a same-length rewrite isn't detected | — (comment, spec) |
| 72 | B10 | New-8 | `server.js:1388` `cssUrls`: unquoted `url(` to its closing `)`, counting nested parentheses and CSS escapes | `test/server.test.js:3743` (`url(cid:nest(1))`, `url(cid:esc\(2\))`) |
| 73 | B10 | New-9 | `server.js:1365` `decodeEntities` on attribute values | same test (`cid:amp&amp;2`, `&quot;` in a style) |
| 74 | B10 | New-10 | `server.js:1430` `htmlLinks`: only src=, href= and CSS url() in style= or `<style>`, one linear pass | same test (prose, title=, name=, alt= not counted) |
| 75 | B11 | NEW-1 | `test/server.test.js:4207` `requireId(...commands)`; the ID test guards SELECT, EXAMINE, LIST and APPEND | `test/server.test.js:4251` the fixture refuses LIST without ID too |
| 76 | B11 | NEW-2 | `server.js:2229` `SERVER_ID_NAME_CHARS` exported; the D17 test derives its cases from it | `test/server.test.js:4303` |
| 77 | B11 | NEW-3 | `requireId` notes the ID itself (wraps the ID handler) | the ID tests |
| 78 | B11 | NEW-4 | `test/server.test.js:4195` `idFields` asserts name/value pairs | the ID tests |

D13 and the D15–D17 decisions: `server.js:2308-2355` (D13), tests `test/server.test.js:2144` (a server that drops the
connection after the whole message, one that refuses RCPT TO, one that drops on DATA, one that refuses the data);
D15 `test/server.test.js:1160`, D16 `:3456`, D17 `:4303`; D14 `package.json`, `package-lock.json`, `server.js:51`,
`README.md:357`, test `test/server.test.js:2029`.

Not tested on purpose: the D13 timeout case (no SMTP timeout setting; it takes the dropped-connection path).

## Review

### SWEEP review (PR #14), step 2

pi's first review (`498d1d1`): approve, five nits (N1–N5) and two small ones; the hotfix guarantees, D13 and the
work list's counts checked and holding. All fixed but one; one finding of our own (R1).

| Finding | Outcome |
|---|---|
| N1 `htmlLinks` reads a `cid:` inside an HTML comment | By design, now documented: Outlook shows what its conditional comments (`<!--[if mso]>`) hold, so skipping comments could drop an image Outlook shows; keeping a part is the safe side. The doc comment (`server.js` `htmlLinks`) and README (Attachments, 2.1.0 list) say comments count, HTML and CSS. Pinned: `<!--[if mso]><img src="cid:mso1">` and `/* url(cid:cssc1) */` keep their parts (B10 "a cid: link counts only in src=, href= and CSS url()") |
| N2 the quote's truncation marker needs the server's `RFC822.SIZE` | Fixed: `replyContext` fetches `MAX_QUOTE_SOURCE_BYTES + 1`, parses the first 2 MiB and marks the quote cut by the size or the extra byte. Next to it: a cut original whose first 2 MiB hold no text now quotes the attribution and the marker instead of nothing (it was silent), and get_email's refusal says "is over 52428800 bytes" when the server gives no size (it said the fetched length as the size). Test: "without the server's size (no RFC822.SIZE)…" (a fixture drops RFC822.SIZE from FETCH answers; red on `498d1d1`), and "a reply's quote reads at most 2 MiB" now expects `<0.2097153>` and the marker for "quote last" |
| N3 the 50 MiB cap: a literal, and in no description | Fixed: `MAX_READ_MIB` from `MAX_READ_BYTES` in the error; get_email, get_draft and update_draft's descriptions state the cap. Test: the bounds-and-results description test |
| N4 README's D15 sentence describes new bodies only | Fixed (doc): README Signature says a draft saved unsigned whose text has a `-- ` line counts what follows it as its block. No behaviour change (the outcome never stacks two signatures) |
| N5 `save-password.ps1` failures naming the credential go to stderr in the console code page | Fixed: `Write-Utf8Line -ToError` writes every stderr line as UTF-8 bytes. Test: `test/credentials.test.js` a second `--remove` prints `No credential named "<name>"; nothing removed.` exactly (non-ASCII case red on `498d1d1`) |
| `decodeEntities` leaves a reference to no character as written; `decodeCssEscapes` gives U+FFFD | Fixed: U+FFFD for 0, a surrogate or past U+10FFFF, as a browser reads it. Test: `cid:bad&#xD800;1` and `cid:zero&#0;1` no longer keep parts named that way; `cid:&#x41;ok` keeps "Aok" |
| `removeCreated` maps ENOENT from `fstatSync(fd)` to "gone" | Not changed: wrong in practice. `fstat` of a descriptor the call holds open does not report ENOENT (the descriptor keeps the file), so only `lstat`'s ENOENT, the name being gone, reaches that branch; the case can't be staged |
| R1 (ours) update_draft's `signature` schema description still gave the pre-D15 rule ("a `-- ` line, or the signature itself") | Fixed: it states D15's block rule. Test: the bounds-and-results description test matches the new wording |

Gate: `npm test` 281/281, 0 skipped (Windows, Node 22.22.3); `npm audit --omit=dev` 0; `node --check` on the changed
`.js`. The new and changed tests were run against `498d1d1`'s `server.js` and `save-password.ps1`: 6 red.

#### Leftover nits (fix check 1)

pi's fix check 1 of `d6d51b4`: every step-2 finding closed, no defect, gates green. These nits are recorded, not
fixed (D1); this is the last item, so they stay unless the owner asks for another sweep.

- NEW-1 `docs/backlog/specs/B3-reply-all-quote.md:28` ("an original with no text gets no quote") and this work list's
  row 26 ("and none after") predate step 2: a cut original with no text in its first 2 MiB now quotes the attribution
  and the marker (`server.js` `quoteOriginal`).
- NEW-2 `server.js:1371` `decodeEntities` reads at most 7 decimal or 6 hex digits, so `&#12345678;` gives U+FFFD then
  `8;`; "as a browser reads it" holds for 0, surrogates and past U+10FFFF only (no CP-1252 mapping of `&#x80;`–`&#x9f;`);
  `entityText` (`server.js:675`, previews) still drops such a reference.
- NEW-3 `test/server.test.js:2158` the no-size test replies only to originals over 2 MiB; no test replies to a short
  original on a server without RFC822.SIZE (the code is right: probed).
- `server.js` get_draft and update_draft descriptions: "A draft over 50 MiB is refused." names no way out
  (download_attachment takes a folder).
- `README.md:266` doesn't say that an image left only in a comment keeps its part through `attachments: []`.
