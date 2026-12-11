# B3 — Better replies: `reply_all` and a quoted original

## Goal

Replies built from `reply_to_uid` behave like a mail client's: optional reply-all, and the original quoted below.

## Step 0

- Read `replyContext` and `mailFromArgs`. Recipients must stay structured (`{name, address}`): PR #1's review A2.

**Step 0 findings (2026-12-11, build):**

- `replyContext` already builds To from the IMAP envelope as `{name, address}` objects (imapflow gives group names
  an empty address, and those are dropped), so Reply-To/From, To and Cc all come from the envelope; the display names
  are never parsed. It now also fetches the source (read-only open, so `\Seen` is untouched) when quoting, and the
  quote uses mailparser's `text` (generated from the HTML for an HTML-only original). `mailFromArgs` merges the
  computed fields with an explicit `to`/`cc`.
- Self-removal applies to every computed reply, not only `reply_all` (the Recipients list says "Removed from both"):
  a plain reply to a message whose Reply-To/From is your own address is now an error asking for `to`; 2.0 addressed it
  to you.
- `SMTP_USER` and `IMAP_USER` are logins: each is compared whole (lower-case), so one that isn't an address matches
  nothing. `EMAIL_FROM` is parsed with `addressparser` for its address (it's operator config, not email content).
- An explicit `to` (the caller's own argument) is parsed with `addressparser`, as nodemailer parses it, only to keep
  its addresses out of a computed Cc. An explicit `cc` with a computed To that comes out empty is an error (nothing to
  move into To).
- Choices the spec leaves open: `reply_all`/`quote_original` given without `reply_to_uid`, or not a boolean, is an
  error; the HTML quote has the attribution line as an escaped `<p>` before the `<blockquote>`; trailing newlines of
  the body and of the original are trimmed before the quote; an original with no text gets no quote; the 50,000-
  character cap counts Unicode code points, so it never splits a surrogate pair; `create_draft`'s result now has `cc` too.
- The original's source is fetched only when quoting, with no bound beyond `get_email`'s own (`readMessage` fetches
  the whole source too); a bound for both is left to the leftover-nits sweep (review F8).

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

### B3 review (PR #4), step 2

| Finding | Outcome |
|---|---|
| F1 `send_email`'s Sent copy carrying the quote has no test | Fixed: the send_email reply_all test asserts `sent_copy` and finds the copy in Sent by Message-ID, quote included (both layouts) |
| F2 three step-0 decisions untested: surrogate-safe cut, no content fetch without the quote, the "the sender" fallback | Fixed: UID 10 fixture (50,001 astral code points) pins the cut; a new describe counts `UID FETCH` commands asking for `BODY[]` (0 with `quote_original: false`, 1 with the quote); a reply to UID 3 (no From) with `to` pins "the sender wrote:" |
| F3 `MAX_QUOTE_CHARS` counted UTF-16 code units, not characters | Fixed: `codePointCut` counts code points (and so never splits a pair); README says "counted as Unicode code points" |
| F4 quote composed inline in `mailFromArgs`; HTML has no separator | Composition moved to `withQuote` (B4's insertion point). The separator: by design, the attribution is its own `<p>` block, so the HTML quote already starts on its own paragraph |
| F5 "No one to reply to" blames your own addresses when the original has none | Fixed: an original with no address in the fields says so ("the original has no address in its Reply-To/From. Give to."); tested with UID 3 |
| F6 `replyOptions` parsed twice per call | Fixed: parsed once in `draftFromArgs` (or once in `send_email`'s non-reply path) and passed to `mailFromArgs` |
| F7 `replyRecipients` mutated the Set `ownAddresses` returned | Fixed: `new Set(ownAddresses(config))` |
| F8 quoting fetches the whole source, unbounded | By design for B3: the same fetch as `get_email`'s `readMessage`; the step-0 findings now name it, and bounding both is for the leftover-nits sweep |
| Docs: README doesn't say the HTML attribution is a `<p>` | Fixed: README and the `quote_original` description say "the attribution in a <p>, the text in a <blockquote>" |
| `dateValue` declared below its first use | Fixed: moved above the reply helpers |
| Plain reply to your own message now errors (2.0 addressed it to you) | by design (owner, 2026-12-11) |

#### Leftover nits (fix check 1)

- F8: a reply's quote fetches the original's whole source (`server.js:502`, `replyContext`), as `get_email`'s `readMessage` does (`server.js:322`); bound both.
- N2: `send_email` without `reply_to_uid` rejecting `reply_all`/`quote_original` (`server.js:1285`) is untested; add `send_email` to the loop at `test/server.test.js:551`.
- N3: `mailFromArgs`'s doc comment (`server.js:638`) doesn't name its required `{ replyAll }` options parameter.
- N4: the `reply_all: true` wording of the no-address error (`server.js:567`) is unpinned (`test/server.test.js:543` covers only Reply-To/From); whether that sentence should suggest `reply_all` is the owner's call.
