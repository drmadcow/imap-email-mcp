# B2 — `send_draft`: send a saved draft exactly as written

## Goal

The safe way to let the assistant send: it writes a draft, the owner reviews it in their mail client, then
`send_draft` sends **that message, unchanged**. Without this, "review first" means sending from the mail client.

## Step 0

- Read how `create_draft`/`update_draft` store drafts (`server.js`: `buildRaw`, `\Draft` flag, Drafts resolution) and
  how `send_email` sends and files the Sent copy; `send_draft` reuses those paths.

## Tool

`send_draft { uid }` — listed only with `ALLOW_SEND=true` (D5); `annotations: { destructiveHint: true,
openWorldHint: true }`. The description says it sends immediately, cannot be undone, and sends the draft exactly as
saved.

## Behaviour

1. Validate `uid` (`parseUid`). Resolve the Drafts folder; open it; `assertExists`.
2. Fetch the draft's raw source (no `\Seen` change: read-only open for the fetch).
3. Refuse a message over 25 MB (`MAX_SEND_BYTES`, the same limit B10 uses), and a draft with no recipient.
4. **Recipients** come from the parsed `To`, `Cc` and `Bcc` (mailparser address objects, groups expanded), deduped
   case-insensitively. Never from display text.
5. **The message sent** is the stored source with exactly two header changes: every `Bcc` header (with its folded
   continuation lines) removed, and `Date` replaced with the send time. Body, other headers, Message-ID,
   In-Reply-To/References and any attachments are byte-for-byte as stored. Sent through nodemailer with `raw` and an
   explicit `envelope` (`from` = the address of `EMAIL_FROM`, `to` = step 4's list).
6. **After the SMTP server accepts it:** file a Sent copy under `SMTP_SAVE_SENT` exactly as `send_email` does, the copy
   keeping `Bcc` and carrying the new `Date`; then remove the draft with `removeOne` (UID EXPUNGE, or only flagged
   without UIDPLUS).
7. **Failures:** SMTP refuses → the draft is untouched and the tool errors. Sent but the Sent copy or the draft
   removal fails → `sent: true` with `sent_copy: "failed: …"` / `draft: "not removed: …"`; never send twice.
8. Result: `{ sent, message_id, accepted, rejected, sent_copy, draft: "removed" | "flagged \\Deleted …" | "not removed: …" }`.

## Tests (both layouts)

- Hidden and refused without `ALLOW_SEND`.
- Create a draft (text + HTML + Bcc + reply threading) → `send_draft` → the SMTP data's body, subject, HTML,
  Message-ID and In-Reply-To match the stored draft byte-for-byte except `Date`; no `Bcc` header on the wire; the
  envelope includes the Bcc address.
- A Bcc header folded over two lines is fully removed.
- The Sent copy has the Bcc and the new Date; the draft is gone (gmail) or flagged `\Deleted` (plain).
- SMTP rejecting the message (smtp-server `onRcptTo`/`onData` error) leaves the draft in Drafts, unflagged.
- Missing UID, a draft without recipients and an oversized draft are errors.

## Docs

README tools table and Safety section ("draft, review, then `send_draft`"); `.env.example` unchanged.

## Review
