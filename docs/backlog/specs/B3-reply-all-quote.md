# B3 — Better replies: `reply_all` and a quoted original

## Goal

Replies built from `reply_to_uid` behave like a mail client's: optional reply-all, and the original quoted below.

## Step 0

- Read `replyContext` and `mailFromArgs`. Recipients must stay structured (`{name, address}`): PR #1's review A2.

## Parameters (on `create_draft` and `send_email`, used only with `reply_to_uid`)

- `reply_all` (boolean, default false).
- `quote_original` (boolean, default **true** when `reply_to_uid` is given).

## Behaviour

**Recipients.**
- To: the original's Reply-To, or its From. With `reply_all`, also the original's To.
- Cc (with `reply_all` only): the original's Cc.
- Removed from both: the owner's own addresses (the address of `EMAIL_FROM`, `SMTP_USER` and `IMAP_USER`,
  case-insensitive). Deduped across To and Cc (To wins). If removing them empties To, the first Cc moves to To; if
  nothing is left, it's an error.
- An explicit `to` or `cc` argument replaces the computed field entirely.
- All computed recipients are address objects, never re-parsed display text.

**Quote.**
- Plain text: the reply body, a blank line, `On <date>, <name or address> wrote:`, then every line of the original's
  text prefixed `> `. The date is RFC 2822-style in UTC; if the original's Date is unparsable, the line is
  `<name> wrote:`.
- Original text is capped at 50,000 characters, with `> [quoted text truncated]` when cut.
- HTML (only when the reply has `html`): the reply's HTML, then `<blockquote>` holding the original's **text**,
  HTML-escaped with line breaks as `<br>`. The original's HTML is never copied (it could carry remote images or
  scripts).
- The quoted original is untrusted content in the user's own outgoing mail. Nothing in it is interpreted.

## Tests (both layouts)

- reply_all: To = Reply-To + the original To minus self; Cc = the original Cc minus self; duplicates removed; self
  only in Cc → absent; an empty To falls back to the first Cc; all-self → error.
- An explicit `to`/`cc` overrides the computed field.
- Quote: the prefix line, `> ` on every line (blank lines too), truncation marker, unparsable-Date wording.
- HTML quote: escaped (`<script>` in the original's text appears as `&lt;script&gt;`); the original's HTML is absent.
- `quote_original: false` → no quote.
- The A2 case still holds with reply_all (a display name containing `,` and `<` never becomes a recipient).

## Docs

README tools table and an example ("reply all to the last email from Sam, quoting it, as a draft").

## Review
