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
