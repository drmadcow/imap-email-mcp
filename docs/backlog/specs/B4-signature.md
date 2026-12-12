# B4 — Signature file

## Goal

The owner's signature is appended to the mail the assistant writes, from a text file the owner edits.

## Step 0

**Step 0 findings (2026-12-11, build):**

- Every composed message goes through `mailFromArgs` (`create_draft`, and `send_email` with and without
  `reply_to_uid`) except `update_draft`, which builds its own message from the stored draft. `send_draft`
  restamps the stored source, so it needs no change to stay unsigned. `send_email`'s Sent copy is built from the
  same message, so it is signed too.
- Placement: B3's `withQuote` adds the quote after the body; the signature goes between them,
  `withQuote(withSignature(body), quote)`, as the spec says (body, signature, quote). A mail client that folds
  everything after `-- ` may fold the quote with it; accepted, the signature belongs under what the user wrote.
- Choices the spec leaves open: an empty body gives the signature alone (`-- \n<signature>`); the body's trailing
  line breaks are trimmed first (as `withQuote` does); the delimiter uses the body's line ending too (CRLF when the
  body has any); a leading BOM is dropped; an empty file means no signature; a file that isn't UTF-8 or isn't a
  regular file is an error like an unreadable one; 10 KB is 10,240 bytes, checked before the read and again after
  it; the path is resolved once in `loadConfig` (relative to the start directory); an empty `html` gets no HTML
  signature (as `withQuote`).
- `update_draft`: "already contains it" is tightened to the signature's lines as **whole lines** (any line
  endings), so a short signature such as a name inside "Thanks, Daryl" doesn't count as present; in HTML it is the
  block this server writes (`-- <br>` + the escaped signature). A new `html` is signed by the same rule; a kept
  body or HTML is never touched. `update_draft` takes `signature` too.
- The file is read only when a signature can be added (not with `signature: false`, not for an `update_draft`
  without a new body or html), before anything is saved or sent; a problem is an error ending "Nothing was saved or
  sent; fix the file and try again."
- Not tested: an unreadable (EACCES) file, which has no portable setup on Windows CI (the missing and not-a-file cases
  take the same path); the CRLF-body branch, which MIME hides (MailComposer writes CRLF, mailparser reads LF); the
  size check after the read (a file that grows between the stat and the read has no portable setup).
- Review step 1 (F1): "already has it" also counts a signature block, a `-- ` line in text or `<br>-- <br>` in HTML,
  so a draft written before `SIGNATURE_FILE` changed keeps its old signature instead of getting a second one.

## Configuration

`SIGNATURE_FILE`: path to a UTF-8 text file (the operator's setting, not the model's). Unset → no signature.

## Behaviour

- Read on **every** compose, so edits apply without a restart. At startup, `validateConfig` reports a set but missing
  or unreadable file, or one over 10 KB.
- Applied by `create_draft` and `send_email` (new mail and replies), placed before B3's quote.
- Plain text: body + `\n\n-- \n` + signature (the standard delimiter, with its trailing space).
- HTML (only when `html` is given): HTML + `<br><br>-- <br>` + the signature HTML-escaped, line breaks as `<br>`.
- A tool argument `signature` (boolean, default true) turns it off for one message.
- `update_draft` with a new `body` appends the signature unless the body already contains it (exact match of the
  signature text), so repeated updates never stack signatures. Without a new body, the stored body is kept as is.
- `send_draft` (B2) sends the draft as stored: no signature added.
- A file that disappears after startup makes the compose an error naming `SIGNATURE_FILE`; it never silently sends
  without the signature.
- CRLF/LF in the file are normalised to the body's line endings; a trailing newline in the file is trimmed.

## Tests (both layouts where mail is stored)

- The draft's text ends with `-- \n<signature>`; HTML ends with the escaped signature (`<b>` in the file shows as
  `&lt;b&gt;`).
- Editing the file between two drafts changes the second draft.
- `signature: false` → none.
- `update_draft` with a body already containing it → one signature, not two; with a new body without it → added.
- The reply order is body, signature, then quote.
- Startup validation: missing file, over 10 KB.

## Docs

README configuration row and a short "Signature" section; `.env.example` line.

## Review

### B4 review (PR #5), step 1

| Finding | Outcome |
|---|---|
| F1: editing `SIGNATURE_FILE` before an `update_draft` of the draft's own body stacks two signatures | Fixed: `textHasSignature`/`htmlHasSignature` also count a `-- ` line (text) or `<br>-- <br>` (HTML), so the draft keeps the signature it has; README and step 0 say so. Test: "update_draft after SIGNATURE_FILE changed" (both layouts) |
| F2: a new body with a kept HTML can carry two different signatures | By design: a kept part is never touched (spec), and a kept HTML already differs from a new body in everything, not only the signature (update_draft's existing rule). The rule is now pinned: a kept unsigned HTML stays unsigned when the body is updated (same test) |
| F3: resolved path, read only with a new body, post-read size check untested | Fixed: config test asserts a relative path resolves from the start directory; "a file that is gone" asserts a subject-only `update_draft` succeeds; the post-read size check is in step 0's "Not tested" (no portable setup) |
| F4: non-boolean `signature` tested only for `create_draft` | Fixed: also asserted for `update_draft` (draft unchanged) and `send_email` (nothing sent) |
| §5 HTML quote runs into the signature on one line | Wrong: the attribution is a `<p>`, a block element, so it starts on its own line; B3's composition, unchanged |
| §5 `~` not expanded | Fixed: README says so |
| §5 symlinks, sync read, delimiter space, test isolation | Notes, no finding |
| §6 `send_email` tools row doesn't mention the signature or the Sent copy | Fixed |

#### Leftover nits (fix check 1)

- N1: `textHasSignature` counts any `-- ` line (`server.js:700`), so a new body with its own `-- ` divider gets no text signature while its HTML (no `<br>-- <br>`) is signed; either compare with the stored draft's own block or say so in `README.md:177`, and pin the divider case.
- N2: the signature-block match is this server's spelling only (`server.js:700`, `:704`): a `--` line without the trailing space or `<br/>` breaks aren't counted, so such a block gets a second one; accept `-- ?` and `<br ?/?>` or record the limit, with a test.
- F2: a new `body` with a kept `html` (or the reverse) can carry two different signatures after the file changed; by design (a kept part is never touched), but `README.md:177` should say so in one clause.
