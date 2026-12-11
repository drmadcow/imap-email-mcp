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
  take the same path); the CRLF-body branch, which MIME hides (MailComposer writes CRLF, mailparser reads LF).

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
