# B6 — Richer listing and search

## Goal

The assistant can triage without opening every email: each result says whether it's read, starred and has
attachments, with a one-line preview; search covers starred, has-attachment, any text, and every folder at once.

## Step 0

- Check what imapflow offers for a partial body fetch (a byte range of one part) and for the PREVIEW extension; pick
  the cheapest way to get ≤ 4 KB of the first text part per message. Record the choice here.
- Check `bodyStructure` from imapflow on the mock servers for: an attachment with `Content-Disposition: attachment`;
  an inline image with a Content-ID (embedded); an inline part with a filename and no Content-ID; a `.csv` sent as
  `text/csv` without a disposition; a name-only part (`Content-Type: …; name=x.pdf`).

### Step 0 findings (build, 2026-12-11)

- **Partial fetch.** imapflow 2.12.2 has no PREVIEW (RFC 8970) support; its `bodyParts: [{ key, maxLength }]` sends
  `BODY.PEEK[<part>]<0.<n>>` (PEEK, so nothing is marked read), and hoodiecrow honours it, including for nested parts
  (`1.1`) and a single-part message's `1`. Chosen: BODYSTRUCTURE in the listing fetch, then one `BODY.PEEK[part]<0.4096>`
  FETCH per distinct part number for the listed messages. Decoding is ours, without a new dependency: base64 and
  quoted-printable (a group or escape cut off at 4 KB dropped), the charset with Node's `TextDecoder` (UTF-8 when unknown;
  a character cut off is left out), HTML reduced to text by removing comments, head/script/style/title and tags and
  decoding character references. Control, bidi and zero-width characters are removed from previews.
- **BODYSTRUCTURE on the mock** (imapflow's parsed form): `Content-Disposition: attachment` gives `disposition:
  'attachment'`; the embedded image gives `id: '<img1>'`, `disposition: 'inline'` and a filename under
  `multipart/related`; the inline image with a filename has no `id`; `text/csv` has no disposition or filename; the
  name-only part has `parameters.name`. imapflow decodes RFC 2231 and encoded-word filenames. A single-part message has
  no `part` (IMAP numbers its body `1`). A `message/rfc822` part has `childNodes` (the inner message); the rule treats
  it as one leaf, so a forwarded message is one attachment and its parts aren't counted.
- **The rule's order** (`messageParts` in `server.js`): body text = the first text/plain and first text/html leaf with no
  `attachment` disposition and no filename; an image with a Content-ID inside `multipart/related` is embedded unless
  marked `attachment` (the disposition wins); every other leaf is an attachment. All five cases are classified as the
  spec says. `index` is 0-based in walk order (embedded images included), so `attachments[i].index === i`.
- **Design notes within the goal.** `get_email` now lists attachments from the same rule (BODYSTRUCTURE, fetched with
  the source), so it and `has_attachments` always agree; `size` is mailparser's decoded size for the same part (same
  part number and filename), else an estimate from the stored size; `content_type` is the declared one (mailparser
  guessed from the extension). Gmail lists a message in every label and in All Mail, so `all_folders` lists a message
  once by Message-ID (the first copy newest first, INBOX first on a tie) and says `duplicates_skipped`. The 2,000 scan
  cap is one budget for the whole call, across folders. With `has_attachment` the result gives `scanned`, not
  `total_matches` (only the scanned messages are known). A folder that can't be opened or searched is listed in
  `folders_failed` rather than failing the call or reading as "no matches"; a lost connection still fails it.
  `has_attachment: false` (only messages without) is accepted as the mirror of `true`. The search text criteria are
  validated (a string, one line, at most 1,000 characters); a non-string was silently ignored before.

## Results (`list_emails`, `search_emails`, `list_drafts`)

Each message gains:
- `seen`, `flagged` (booleans from the flags; `flags` stays).
- `has_attachments` (boolean), by the shared rule below.
- `preview`: up to 160 characters of the first text part, transfer-encoding and charset decoded, whitespace
  collapsed; HTML-only messages get the text of the HTML (tags stripped). Fetched without marking read (read-only
  open). At most 4 KB fetched per message. Parameter `previews` (boolean, default true).

**Attachment rule** (one helper, also used by `get_email` and later B9). An attachment is a non-multipart part that
is not the message's body text and either:
- has `Content-Disposition: attachment`; or
- has a filename (disposition or Content-Type `name`) and is not an embedded image; or
- is a non-text, non-multipart part; or
- is a text part other than the first text/plain or text/html body part.

An image with a Content-ID inside `multipart/related` is **embedded**, not an attachment. `get_email`'s attachment
entries gain `index` (stable order) and `embedded: true` for embedded images.

## Search (`search_emails`) gains

- `flagged` (boolean): `\Flagged` set or not.
- `text`: anywhere in headers or body (IMAP TEXT).
- `has_attachment: true`: IMAP can't search for it, so the newest matches are checked in batches (newest first) by
  body structure until `limit` are found or 2,000 have been checked. The result says `scanned` and, when the cap
  stopped it, `scan_limit_reached: true`.
- `all_folders: true`: searches every selectable folder except Trash and Junk (by special use), at most 100 folders.
  Results carry `folder`, are merged newest-first by internal date, and `limit` applies to the merged list. The
  `folder` parameter is then ignored; the result lists `folders_searched`.

## Tests (both layouts)

- Flags and previews: a quoted-printable UTF-8 body and a base64 ISO-8859-1 body give correct previews; an HTML-only
  body's preview has no tags; listing doesn't set `\Seen`; `previews: false` omits them.
- Attachment rule: each step-0 case classified as specified; `get_email` marks the embedded image.
- Search: `flagged`, `text`, `has_attachment` (including the scan cap with a lowered cap), `all_folders` skipping
  Trash/Junk and merging by date across folders.

## Review

### B6 review (PR #7), step 1

| Finding | Outcome |
|---|---|
| F1: an `all_folders` `total_matches` counts a message once per folder while `messages` lists it once | Fixed in the docs (by design in the code: the per-folder SEARCH counts are all that is known, and only the fetched candidates have a Message-ID): the `search_emails` description and README say `total_matches` adds up each folder's matches and `duplicates_skipped` counts the copies left out. Description test asserts it |
| F2: with `has_attachment` the shared budget runs out and later folders are still reported in `folders_searched`; `folder_limit_reached` named nowhere | Fixed: once the budget is spent, the remaining folders are not opened or searched; they are listed in `folders_not_scanned` (and `scan_limit_reached: true`), so `folders_searched` lists only folders the scan reached. Description and README name `folder_limit_reached`, `folders_not_scanned` and the folder-by-folder, INBOX-first budget. The scan-cap test asserts `folders_searched: ['INBOX']` and `folders_not_scanned` (red on the old code) |
| F3: `get_draft`'s attachment list changed too, undocumented and untested | Fixed: README row, "Since 2.0" line, paragraph and `get_draft`'s description say so; `list_drafts carries the same fields` asserts `get_draft`'s list on the draft fixture. `update_draft` no longer fetches BODYSTRUCTURE (`readMessage(..., { structure: false })`); new test "update_draft does not fetch the body structure it never shows" (red on the old code) |
| F4: `searchText` counts the 1,000 cap in UTF-16 units; the schema counts code points | Fixed: code points (a string over 2,000 units is refused without counting). Test: 1,000 emoji accepted, 1,001 refused (red on the old code) |
| F5: without a BODYSTRUCTURE, `has_attachments` is absent and `get_email` lists no attachments | Fixed: `get_email`/`get_draft` fall back to mailparser's list (2.0's shape, without `index`/`embedded`) instead of an empty list that would say "no attachments"; listing keeps leaving `has_attachments` out (reporting `false` would be a guess), and the listing descriptions and README say so. New test strips BODYSTRUCTURE from the server's FETCH (red on the old code) |
| F6: the PR body's test counts don't add up | Fixed in the PR body: 25 fail against the base (24 new plus the extended configuration test), 108 pass (of 133: the counts on the pre-fix head, before the step-2 review fixes added tests) |
| F7.1: `previews: false` pinned only for `list_emails` | Fixed: the test also runs `search_emails` (one folder and `all_folders`) and `list_drafts` with `previews: false` and checks no preview and no content FETCH (each mutation now red) |
| F7.2: "a lost connection still fails it" unpinned | Fixed: new test drops the connection on Archive's EXAMINE and expects an error (red without `if (!client.usable) throw err`) |
| F7.3: case-insensitive `hasFlag` untested | Fixed: new test with `\seen`/`\FLAGGED` stored (red with an exact comparison). Provider-specific star flags (Yahoo) are not `\Flagged` and are not reported: the IMAP truth, by design |
| F7.4: the `\NonExistent` filter has no fixture | Test added (a `\NonExistent` folder is neither searched nor tried). The line itself stays as defence in depth: imapflow already adds `\Noselect` to a `\NonExistent` entry (`commands/list.js:105-112`), so removing only it can't be caught; by design |
| F7.5: a blank criterion meaning "not given" untested | Fixed: `subject: '   '` lists all 11 (red when blanks are kept) |
| F7.6: the merge's UID tie-break is dead in practice | By design: it makes the order a total order in the comparator instead of relying on sort stability and push order |
| Nit: a one-folder search doesn't name its folder | Fixed: `list_emails` and one-folder `search_emails` results carry `folder` (as `list_drafts` does); new test |
| Nit: `duplicates_skipped` is a floor | By design: it counts the copies left out of the returned list (copies past `limit` would not have been listed anyway); now documented so |
| Nit: a 160-code-point cut can separate a combining mark | By design (same as PR #1's nit b): surrogate-safe is what matters |
| Nit: `decodedSize` assumes 76-character lines | By design: only the fallback when mailparser doesn't list the part, and labelled an estimate |
| Nit: `list_drafts` lacks the untrusted-content note | Fixed: description carries `UNTRUSTED`; description test |
| Nit: `update_draft` fetches an unused BODYSTRUCTURE | Fixed (see F3) |
| Nit: the size lookup's `partId` match | No action: pi's probe confirms mailparser's `partId` is the IMAP part number |

### B6 review (PR #7), step 2 (after fix check 1)

| Finding | Outcome |
|---|---|
| N1 (defect): `has_attachment` treated a message whose structure the server didn't give as checked, so `true` and `false` both came back empty with nothing said | Fixed: such a message is counted in `structure_unavailable` (`scanAttachments`, `scanResult`), never as a match or a non-match; description and README say so. The no-structure test now runs both `has_attachment: true` and `false` and expects `structure_unavailable: 11` (red on the old code) |

#### Leftover nits (fix check 1)

- N2: `server.js:1440`, `:1510`, `README.md:170` the descriptions promise `index`/`embedded`; say the no-structure fallback (`attachmentList`) lists mailparser's attachments without them (an embedded image then shows as a plain attachment).
- N3: `test/server.test.js` (scan-cap test) the skip's `scan.capped = true` in `searchAllFolders` has no test of its own; add a fixture whose folder's matches exactly use up the budget.
- N4: `docs/backlog/specs/B6-listing-search.md:95` the F6 row's counts (25 fail / 108 pass of 133) are the pre-fix head's; say so.
- N5: `server.js:834` with `structure: false` `readMessage` still builds the (fallback) attachment list `update_draft` never shows; skip it, and keep "no structure asked" apart from "the server gave none".

### B6 review (PR #7), step 3 (after fix check 2)

| Finding | Outcome |
|---|---|
| M2 (defect: a test that passes when the feature is broken): nothing asserted `structure_unavailable` is absent when the server gives every structure | Fixed: the one-folder and all-folder `has_attachment` tests assert it is absent (red when every scanned row is counted as unknown) |

#### Leftover nits (fix check 2)

- M1: `server.js:648` `scanned` counts the requested UIDs, so one expunged between the SEARCH and the FETCH counts as scanned (it no longer exists, so not listing it is right); count `batch.length - rows.length` or word `scanned` as "asked for".
- M3: `server.js` (search_emails description) and `README.md:170` say `structure_unavailable` appears only when some message had no structure, and write it `structure_unavailable: <n>`.
- M4: `docs/backlog/specs/B6-listing-search.md` leftover nit N2 cites `server.js:1440`/`:1510` from f56c43f; the texts are now at `:1447`/`:1519`.

#### Leftover nits (fix check 3)

- P1: `test/server.test.js` (no-structure test) no fixture mixes messages with and without a structure, so the `structure_unavailable` count and "judged rows are still listed" are pinned only for all-or-none; add a storage where some FETCH rows lose BODYSTRUCTURE (it also closes N3). The step-3 M2 row covers only the absent-when-complete half.
- P2: `test/server.test.js:1318` the second M2 assertion is in the all-folders merge test, not the scan-cap test (`:1267`); add it there too.
- P3: the M3 leftover nit describes wording that `server.js:1472-1473` and `README.md:170` don't have yet (no colon, no "when there are any").
- P4: `test/server.test.js:1318` `assert.equal(files.structure_unavailable, undefined)` has no failure message.
- P5: PR #7's body gives only the pre-fix base counts (25 fail / 108 pass of 133).
