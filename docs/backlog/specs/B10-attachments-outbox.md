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

At most 10 attachments, `MAX_ATTACHMENT_BYTES` each, and `MAX_SEND_BYTES` (25 MB, B2) for the whole message. Duplicate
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

## Review
