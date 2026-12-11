# B9 — Attachment folder and `download_attachment`

## Goal

The assistant can save an email's attachments for the owner, but only into one folder the owner chose, without
overwriting anything and whatever the sender named the file (D3). This item creates the folder that B10 attaches from.

## Configuration

- `ATTACHMENT_DIR`: an absolute path. Unset → no attachment tool is listed (and B10's parameters don't exist).
- At startup: the directory must exist (it's not created, so a typo doesn't silently make a new tree);
  `outbox/` and `received/` are created inside it if missing. `ATTACHMENT_DIR`, `outbox` and `received` must be real
  directories, not symlinks or junctions (`lstat`); otherwise a startup problem. Their real paths are resolved once.
- `MAX_ATTACHMENT_BYTES` (default 25 MB) caps one attachment.

## Tools

- `list_attachments {}` → `{ outbox: [{ name, size, modified }], received: [...] }`: regular files directly inside
  each folder (no recursion; symlinks, subfolders and other entries skipped), at most 500 per folder, newest first.
  Read-only.
- `download_attachment { uid, folder?, index? }`: saves one attachment (by `index` from `get_email`) or, without
  `index`, every non-embedded attachment, into `received/`. Returns `[{ index, saved_as: "received/<name>", size }]`
  (relative to `ATTACHMENT_DIR`; no absolute paths in results).
- No tool takes a path or a target name.

## Saving

- The name comes from the attachment's filename (untrusted): take the part after the last `/` or `\`; remove control
  characters and `<>:"|?*`; strip leading dots and trailing dots and spaces; a Windows reserved name (`CON`, `PRN`,
  `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with any extension) gets a `_` prefix; cap at 150 characters keeping the
  extension; empty → `attachment-<index>` with an extension from the content type when known.
- Opened with `wx` (exclusive create). A name that exists gets ` (2)`, ` (3)`, … before the extension, up to 1,000
  tries. Nothing is ever overwritten.
- Before writing, the target's resolved directory must equal `received`'s real path.
- Over `MAX_ATTACHMENT_BYTES` → that attachment is refused (others still saved), and the result says so.
- Uses B6's attachment rule and indexes.

## Tests

- Hostile names: `../../evil.txt`, `..\\..\\evil.txt`, `C:\\Windows\\evil.dll`, `/etc/passwd`, `CON.txt`, `a<b>.pdf`,
  `.bashrc`, `name. . .`, a 400-character name, an empty name, a name with a newline. Each lands inside `received/`
  with the specified name; nothing is created outside it.
- Two downloads of the same file → `x.pdf`, `x (2).pdf`; an existing file's content unchanged.
- Size cap; `index` out of range; embedded images skipped without `index`.
- Startup: missing dir; `received` a symlink/junction (junctions on Windows via `fs.symlinkSync(target, path,
  'junction')`); `ATTACHMENT_DIR` a file.
- No `ATTACHMENT_DIR` → tools absent and refused.

## Docs

README "Attachments" section: the folder layout, that only files the owner places in `outbox/` can ever be sent (B10),
and that downloads land in `received/`.

## Review
