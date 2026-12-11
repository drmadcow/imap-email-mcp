# B4 — Signature file

## Goal

The owner's signature is appended to the mail the assistant writes, from a text file the owner edits.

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
