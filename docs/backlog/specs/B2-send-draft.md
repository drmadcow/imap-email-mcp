# B2 — `send_draft`: send a saved draft exactly as written

## Goal

The safe way to let the assistant send: it writes a draft, the owner reviews it in their mail client, then
`send_draft` sends **that message, unchanged**. Without this, "review first" means sending from the mail client.

## Step 0

- Read how `create_draft`/`update_draft` store drafts (`server.js`: `buildRaw`, `\Draft` flag, Drafts resolution) and
  how `send_email` sends and files the Sent copy; `send_draft` reuses those paths.

**Step 0 findings (2026-12-11, build):**

- `create_draft`/`update_draft` APPEND MailComposer output with `\Draft \Seen` to the resolved Drafts folder; a fetch
  of the source returns those bytes. `send_email`'s Sent filing is now two helpers (`sentCopySkipped`, `appendSent`)
  that both tools use; `send_email`'s behaviour is unchanged.
- nodemailer with `raw` streams the bytes as given (no Date or Message-ID added), but its `info.messageId` is a
  generated ID that isn't in the message. `message_id` is therefore the draft's own `Message-ID` (null if it has none).
- Added within the goal, so a send can't go out twice or touch the wrong message:
  - A draft flagged `\Deleted` is refused. Without UIDPLUS a sent draft is only flagged, and a retry would send it
    again.
  - The draft is removed in the same IMAP session, after Drafts is re-selected read-write, and only if its
    UIDVALIDITY is unchanged since the fetch (otherwise `draft: "not removed: …"`).
  - `partial: true` when the message was sent but the Sent copy failed or the draft is still in Drafts unflagged.
  - The size is checked from RFC822.SIZE before the source is fetched, and again on the source.
  - A draft with no `Date` gets one, first in the header; repeated `Date` fields become one.
- The envelope sender is the first address `addressparser` finds in `EMAIL_FROM`. `MAX_SEND_BYTES` is 25 MiB
  (26,214,400 bytes), defined here for B10 to reuse.
- `.env.example` gets no new setting; its `ALLOW_SEND` comment now names `send_draft` too.

## Tool

`send_draft { uid }` — listed only with `ALLOW_SEND=true` (D5); `annotations: { destructiveHint: true,
openWorldHint: true }`. The description says it sends immediately, cannot be undone, and sends the draft exactly as
saved.

## Behaviour

1. Validate `uid` (`parseUid`). Resolve the Drafts folder; open it; `assertExists`.
2. Fetch the draft's raw source (no `\Seen` change: read-only open for the fetch).
3. Refuse a message over 25 MiB (`MAX_SEND_BYTES`, the same limit B10 uses), and a draft with no recipient.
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

### B2 review (PR #3), step 2

| Finding | Outcome |
|---|---|
| F1 `partial` derived from the message wording | Fixed: `partial` comes from the states (`copyFailed`, and `draftLeft` from `removeOne`'s state, the UIDVALIDITY branch or a thrown removal). No behaviour change; the three "send_draft after the send" tests cover each partial shape. |
| F2 the "do not retry" sentence written twice | Fixed: `SENT_DRAFT_MESSAGES['not-flagged']` is built with `draftNotRemoved`. Same text as before. |
| F3 the description omits the size bound | Fixed: "A draft larger than 25 MiB is refused before anything is sent."; asserted in the bounds-and-results config test. |
| F4 "25 MB" for 26,214,400 bytes | Fixed: "25 MiB" in the code comment, the error (`at most 26214400 bytes (25 MiB)`), the description and README. |
| F5 README's flagged `\Deleted` entry doesn't name `send_draft` | Fixed: one bullet naming `draft`, not `partial`, and the `\Deleted` refusal. |
| F6 `accepted`/`rejected` unpinned | Fixed: the main send test asserts `accepted` is the envelope addresses and `rejected` is empty (pins current behaviour). |
| F7 two concurrent calls for one draft both send | Defect, fixed rather than recorded: `send_draft` claims the draft (IMAP host, port, user, UID) before its first await and refuses a second call while the first runs ("already being sent by another send_draft call"). New test: two calls via `Promise.all` put one message on the wire (two without the fix). Known limit: two separate server processes on one mailbox can still both send. |
| (review stage) an SMTP error after DATA was transmitted (timeout or dropped connection before the 250 reply) | Recorded for the owner, not changed: the tool errors and the draft is untouched, so a retry could send a message the server did in fact accept. `send_email` has the same ambiguity; a wording change for network errors would cover both tools. |

#### Leftover nits (fix check 1)

- N1 `README.md:197`: "the result is not `partial`" for a flagged draft is wrong when the Sent copy also failed (`server.js:1231`, `copyFailed || draftLeft`); no test covers the overlap.
- N2 `docs/backlog/specs/B2-send-draft.md:42` ("over 25 MB") and `docs/backlog/specs/B10-attachments-outbox.md:28` ("25 MB, B2") still say MB, not MiB.
- N3 `server.js` send_draft description hard-codes "25 MiB" instead of deriving it from `MAX_SEND_BYTES`, so the bounds test can go stale-green.
- N4 `test/server.test.js:575-576` pins only the all-accepted `accepted`/`rejected` shape; the keys are undocumented in README and the description.
- N5 `server.js:1166-1173`: the in-flight claim covers send_draft against send_draft only, and its key names no folder; the spec records only the two-process limit.
- N6 this spec: the SMTP-after-DATA ambiguity sits only in the step-2 table, not here, so the leftover sweep would miss it; it is listed here: an SMTP network error after DATA leaves the draft untouched and a retry could send twice (`send_email` too).
