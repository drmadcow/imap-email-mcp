# B10 — Attachments on drafts and sends, from `outbox/` only

## Goal

The assistant can attach files to drafts and sent mail, but only files the owner deliberately put in
`ATTACHMENT_DIR/outbox/` (D3). An email trying to make the assistant attach `~/.ssh/id_rsa` has no way to name it.

## Parameters

`attachments`: an array of **bare file names** in `outbox/` (from `list_attachments`), on `create_draft`,
`update_draft` and `send_email` (and replies). Present only when `ATTACHMENT_DIR` is set (B9).

## Validating a name

Refused unless all hold:
- a non-empty string with no `/`, `\`, `:`, NUL or control character; not `.` or `..`; no leading `.`; not a Windows
  reserved name; ≤ 255 characters;
- `lstat(outbox/<name>)` is a regular file (a symlink or junction is refused);
- opened (`r`; `O_NOFOLLOW` where the platform has it), then `fstat` on the handle: a regular file, `nlink === 1`
  (hard links refused), and the same `dev`/`ino` as the `lstat`;
- `realpath(outbox/<name>)`'s directory equals `outbox`'s real path.

The content is read **from that handle**, so a file swapped after the checks is never what gets attached.
`received/` files can't be attached: the owner must move one to `outbox/` first.

## Limits

At most 10 attachments, `MAX_ATTACHMENT_BYTES` each, and `MAX_SEND_BYTES` (25 MiB, B2) for the whole message. Duplicate
names in one call → error.

## Behaviour

- Built by MailComposer (filenames encoded per RFC 2231; content type from the extension, else
  `application/octet-stream`).
- `update_draft`: without `attachments`, the draft's existing attachments are kept (re-attached from the stored
  message, not from disk); with `attachments`, they replace the old ones; `attachments: []` removes them.
- `send_draft` (B2) already sends whatever the draft holds.
- Results list the attached names and sizes.

## Tests (both layouts where mail is stored)

- Draft and SMTP data carry the attachment with the right bytes, name and type.
- Refused: `../x`, `..\\x`, `C:\\x`, `sub/x`, `.env`, `CON`, a file in `received/` named without the folder, a symlink
  (where creatable) and a junction in `outbox/` pointing outside, a hard link to a file outside, a subfolder name,
  over the size and count limits, duplicates.
- A file replaced between validation and read (simulated through an injected hook) → what is sent is the content of
  the handle that was checked, or an error; never the replacement.
- `update_draft` keeps, replaces and removes attachments as specified.
- Without `ATTACHMENT_DIR` the parameter is absent and refused.

## Docs

README "Attachments": the outbox rule, and the gap the folder can't close in Claude Code (the assistant's own file
tools could copy a file into `outbox/`): recommend a Claude Code permission rule that asks before any write into
`outbox/`, and keeping `send_email`/`send_draft` on "ask".

## Step 0 (build, 2026-12-11)

Checked against `b9-attachment-download` (fab813b). No open question for the owner; these settle details within the goal:

- **A hole the goal closes:** `body` and `html` reached nodemailer as given, and nodemailer reads a part given as
  `{ path }` from disk and fetches one given as `{ href }`. So `create_draft { body: { path: "~/.ssh/id_rsa" } }`
  saved that file in a draft (checked on the base: the draft is created), and `send_email` would have sent it. Now
  `body` and `html` must be text, and every message is composed with nodemailer's `disableFileAccess` and
  `disableUrlAccess` (on each message and on the SMTP transport), so no argument can make it read a path or fetch a URL.
- **Reuse of B9:** `attachmentFolders` (startup checks, real paths) and `checkFolder` before each file (a moved,
  removed or linked `outbox/` stops the call, as for `received/`); `RESERVED_NAME` for device names.
- **Names**, besides the spec's rule: `<>"|?*` (not file name characters on Windows), a trailing dot or space (Windows
  drops them, so `x.txt.` would open `x.txt`) and lone surrogates are refused too; the device-name check also runs on
  the NFKC form (`COM¹`). An error names the argument's position and shows the name JSON-quoted; no absolute path.
- **Checks, in order:** `lstat` (a regular file; a link, junction or folder refused), open (`O_RDONLY`, plus
  `O_NOFOLLOW` and `O_NONBLOCK` where they exist, so a FIFO swapped in can't block), `fstat` on the handle (a regular
  file, the same device and file id as the `lstat`, `nlink === 1`), then the real path's directory must be `outbox/`'s
  real path. A file system that reports file id 0 is refused (the identity check would mean nothing there). Ids are
  compared as bigints. Two names for one file (a case variant on Windows or macOS) count as a duplicate.
- **Limits:** the per-file limit is `MAX_ATTACHMENT_BYTES` but never more than what is left of `MAX_SEND_BYTES`, so at
  most 25 MiB is ever read and held; a file is read from its handle up to that limit plus one byte. After the build,
  the whole message must be at most `MAX_SEND_BYTES` (base64 adds about a third), for drafts too, since `send_draft`
  would refuse a bigger one. That check applies only when files from `outbox/` are attached, so a large draft made
  elsewhere can still be updated. Any refusal stops the call: nothing is saved or sent.
- **Types:** from the extension (nodemailer's `detectMimeType`), lower-cased; a type outside `application`, `audio`,
  `font`, `image`, `model`, `text`, `video` (e.g. `message/rfc822` for `.eml`, which can't be base64-encoded) is
  `application/octet-stream`. Every attached file is `Content-Disposition: attachment`, base64.
- **Order:** the files are read before anything else in the call (and `send_email` reads them only after the
  `ALLOW_SEND` check). The message, `send_email`'s size check and its Sent copy are all built from the same bytes;
  nothing reads a file twice.
- **update_draft keeping attachments** applies with or without `ATTACHMENT_DIR`: it reads no file, and before B10
  `update_draft` silently dropped a draft's attachments. Kept attachments come from the stored message (mailparser):
  filename without control characters, type kept if it is a bare `type/subtype` (else `application/octet-stream`),
  disposition `inline` or `attachment`, and a Content-ID kept (printable, without `<>`) so an embedded image stays
  embedded. The old draft is parsed with `keepCidLinks`, so its HTML keeps `cid:` links instead of data: URLs.
- **Results:** `attachments: [{ name, size }]` on `create_draft`, `send_email` and `update_draft` when the argument is
  given; `update_draft` without it gives `kept_attachments: [{ filename, size }]` when the draft had any.
- **send_draft** refuses an `attachments` argument (it sends the draft as saved) instead of ignoring it.
- **Test hook:** `config.outboxHook(stage, name)`, set only by tests on the config object (as `attachmentScanLimit`),
  runs after the `lstat` (`checked`) and before the read (`opened`). On Windows a file that is open can't be replaced
  (`EPERM`), so the "replaced after the checks" test proves the replacement on Linux and the refusal on Windows; file
  symbolic links need a privilege on Windows, so that case runs where one can be made (junctions run everywhere).

## Review

### B10 review (PR #11), step 2

pi's review of `feb9728` found no defect and twelve nits (N1-N12); our own read added three defects (R1-R3). Each was
checked against the code first.

| Finding | Outcome |
|---|---|
| R1 (own) On Windows a short 8.3 name reached a hidden file: `B10HID~1` attached `outbox/.b10hidden`, past the leading-dot rule | Fixed: the real name (`basename` of the real path) must pass `outboxNameProblem` too ("is another name for ..."); the neighbouring case, a short name or case variant of an allowed file, is attached under its real name. Test: second name / 8.3 (runs where 8.3 names exist) |
| R2 (own) A file written to between the `fstat` and the read was attached grown or cut short (half-written) | Fixed: read into one buffer of the checked size plus a byte; any other length is "changed while it was being read": a file whose size changes is refused (a rewrite of the same length during the read is not detected; noted in the sweep). Test: removed between check and open, grown, cut |
| R3 (own) A kept text attachment lost its charset (mailparser's `contentType` has none), so a Latin-1 file came back as unlabelled text | Fixed with N8: the part's declared type and its `charset` are kept. Test: kept parts of every kind |
| N1 a file held twice (chunks, then concat); `send_email` builds the message a third time for the size check | Fixed the double hold (one buffer, `readHandle`). The extra build is by design: the bound must measure the encoded message (an estimate could let one over 25 MiB through), and it is transient and bounded |
| N2 `readSync`'s fifth argument is a stride | Wrong: it is the file position (`fd, buffer, offset, length, position`), so the old call was right; the rewrite says so in a comment |
| N3 `send_draft` measures the stored draft, which IMAP grows | Wrong: APPEND stores the literal as given (RFC 3501 6.3.11), so `send_draft` measures the very bytes `create_draft`/`update_draft` checked, with the same `> MAX_SEND_BYTES` |
| N4 some names `list_attachments` shows can't be attached | Fixed: the tool description and README name them |
| N5 README name rule shorter than the code's | Fixed: lone surrogates, `.`/`..`, the NFKC forms |
| N6 invisible (Cf) characters accepted | By design: outbox/ names are the owner's own files, not normalised; the identity check catches the same file twice |
| N7 a list or `[]` left the HTML pointing at a removed `cid:` image | Fixed: an image the HTML (as saved) shows stays with it and is listed in `kept_attachments`; a new HTML without it drops it. Test: list, `[]`, new HTML |
| N8 kept type re-detected by mailparser from the filename | Fixed: the part's declared type is kept (with R3's charset) |
| N9 untested kept branches and the open-ENOENT arm, 0-byte file | Fixed: tests for unnamed, inline without Content-ID, RFC 2231 name, empty part; removed before open; an empty outbox file |
| N10 the 100 MiB ceiling doesn't apply to attaching | Fixed: README row, `.env.example`, and the tool description shows the cap that applies |
| N11 a second name for one file was read before the refusal | Fixed: the file id is checked on the handle before the read. Test: hook sees one read |
| N12 `refused()` could throw a TypeError | Fixed (`res.error ?? ''`) |

### B10 review (PR #11), step 2 after fix check 1

pi's fix check 1 of `eddd6a7`: all step-2 items closed or recorded; four new findings.

| Finding | Outcome |
|---|---|
| New-2 `shownInHtml` matched a substring, so `attachments: []` kept a part "logo" the HTML doesn't show when it shows `cid:logo1` | Defect, fixed: a link is the whole token after `cid:`, URL-decoded (RFC 2392), compared to the Content-ID; the neighbouring case, `cid:pic%40example.com` for the part `pic@example.com`, was dropped before and now stays. Test: prefix, whole and encoded cids |

#### Leftover nits (fix check 1)

- New-1 `server.js` `readAttachments`/`attachedList`: a result's `name` is the name asked for (`OK.TXT`, `AVERYL~1.TXT`) while the part carries the real name; report the real name too.
- New-3 `server.js` `checkMessageSize`: the bound runs only with files from `outbox/`, so `attachments: []` keeping a shown image skips it (the message is never bigger than the stored draft, as the spec's carve-out allows); say so in the docstring or include kept parts.
- New-4 `server.js` `readHandle` docstring and the R2 row: only a size change is detected, not a same-length rewrite during the read; say "a file whose size changes".

### B10 review (PR #11), step 2 after fix check 2

pi's fix check 2 of `9f92d1c`: New-2 fixed, New-1/3/4 correctly recorded; three new findings, all on the `cid:` match.

| Finding | Outcome |
|---|---|
| New-5 the token ended at `"`, `'`, `(`, `)`, which a kept Content-ID may hold, so an image the HTML shows (`cid:paren(1)`, `cid:it's`) was dropped | Defect, fixed: the link ends where its attribute or `url()` ends (the quote before `cid:`, `)` after `url(`, else whitespace or `>`). Test extended: quoted, unquoted and `url()` links, cids with `(`, `)`, `'` |
| New-6 decoded only, so a Content-ID holding `%40` verbatim no longer matched the link as stored | Fixed with New-5 (the neighbouring case, so code too): the link matches as written or URL-decoded. Test: `cid:pct%40verbatim` |
| New-7 docstring said "bracket" | Fixed with New-5's docstring |

#### Leftover nits (fix check 3)

- New-8 `server.js` `shownInHtml`: inside an unquoted `url(` the link ends at the first `)`, so `url(cid:paren(1))` (or `paren\(1\)`) doesn't keep the part; count paren depth or read CSS escapes.
- New-9 `server.js` `shownInHtml`: an entity-escaped link (`cid:amp&amp;2`) is compared as written; unescape `&amp;`, `&quot;`, `&#39;` and the like first, or document it.
- New-10 `server.js` `shownInHtml`: any `cid:` in the HTML counts, also in prose or `title=`/`name=`, so such a part stays (bounded: one extra inline part, listed in `kept_attachments`); read only `src=`, `href=` and `url(`.
