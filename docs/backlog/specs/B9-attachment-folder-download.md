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

## Step 0 (build, 2026-12-11)

Checked against `b8-credential-store` (eeaf9ee). No open question for the owner; these settle details within the goal:

- **Rule and indexes:** B6's exported `messageParts(bodyStructure)` is used as is, so `index` is `get_email`'s. A
  message the server gives no structure for (`get_email` then lists mailparser's attachments without `index`) is an
  error: nothing is saved.
- **Fetching:** imapflow's `download()` with `decodeText: false` (transfer encoding decoded, a text attachment kept in
  its own charset) and `maxBytes: MAX_ATTACHMENT_BYTES + 1`, so no more than that is downloaded; it fetches with
  `BODY.PEEK` (checked against hoodiecrow), and the folder is opened read-only. A part the structure already shows
  is over the limit (base64 at 90% of 3/4 of its size, quoted-printable at a third, others at their size) is refused
  without downloading.
- **Limit:** "25 MB" is 25 MiB (26,214,400 bytes), as `MAX_SEND_BYTES`. `MAX_ATTACHMENT_BYTES` may be at most
  100 MiB: each attachment is held in memory and written only once complete, so a refused or failed one leaves no
  partial file.
- **Names**, added to the rule: Unicode NFKC first (full-width `／`, `＼`, `．`, `：` become ASCII before the split, and
  `COM¹` is `COM1`); format characters (bidi, zero-width), lone surrogates and line/paragraph separators are removed
  with the control characters; leading spaces are stripped with the leading dots; the reserved names also cover
  `COM0`, `LPT0`, `CONIN# B9 — Attachment folder and `download_attachment`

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
, `CONOUT# B9 — Attachment folder and `download_attachment`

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
 and `CON .txt`; besides 150 characters a name is cut to 200 UTF-8 bytes (ext4
  allows 255 bytes, NTFS 255 UTF-16 units, and ` (1000)` must still fit). The extension is a final dot and 1 to 20
  characters that aren't dots or spaces. The fallback's extension comes from nodemailer's `detectExtension` (no new
  dependency); an unknown type gets none.
- **Never overwriting, never escaping:** each name is created with `O_CREAT | O_EXCL` (and `O_NOFOLLOW` where it
  exists); any existing entry at the name (file, folder, link, junction) counts as taken. Before each file,
  `ATTACHMENT_DIR` and `received/` are checked again (`lstat`: real folders; real paths unchanged since startup);
  after creating it, the file's real directory must be `received/`'s real path before anything is written. A changed
  folder stops the call (`failed` for the rest).
- **Results:** the array of the spec; each entry also has `filename` (the sender's, as `get_email` shows it), and
  `refused` (over the limit) or `failed` (with the reason) instead of `saved_as`. At most 100 attachments are saved per
  call; the rest are `failed: not attempted` and can be saved by `index`. An `index` out of range, or a message
  with nothing to save, is an error.
- **list_attachments:** `outbox_total`/`received_total` and `*_truncated: true` when a folder has more than 500 files.
- **Without ATTACHMENT_DIR**, calling either tool says attachments are disabled (as `SEND_DISABLED` does for sending).
- Seen on Windows 11: creating `CON` makes an ordinary file there; the `_` prefix is applied on every platform anyway.

## Review
