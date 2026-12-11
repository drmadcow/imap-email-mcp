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
