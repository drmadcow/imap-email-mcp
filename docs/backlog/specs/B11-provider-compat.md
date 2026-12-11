# B11 — Provider compatibility: IMAP ID and Proton Mail Bridge

## Goal

Work with providers that need the client to identify itself (163.com and other NetEase servers refuse SELECT
otherwise), and with Proton Mail Bridge without manual Sent-folder settings.

## Step 0

- Read imapflow's `clientInfo` option and when it sends ID (automatically after login when the server advertises ID,
  or only on request). Record it here.
- Check hoodiecrow's ID plugin: can a test see what the client sent, and can it return a configurable server ID?

## Behaviour

- **ID:** when the server advertises `ID`, the client sends `name: "imap-email-mcp"` and `version: <VERSION>`, and
  nothing else (no vendor, OS or user details). Use imapflow's own mechanism; call it explicitly only if step 0 shows
  imapflow doesn't send it.
- **Server identity:** the server's ID response (imapflow's `serverInfo`) is used only for the Sent-copy decision
  below, never shown to the model.
- **`SMTP_SAVE_SENT=auto`** also skips the copy when the IMAP server's ID name contains "Proton" (Bridge files sent mail
  itself), in addition to today's Gmail and Outlook hosts. The decision is made on the IMAP connection that would
  write the copy.

## Docs

README "Proton Mail Bridge": IMAP `127.0.0.1:1143` with `IMAP_TLS=false` (STARTTLS, required by default after B5),
SMTP `127.0.0.1:1025` with `SMTP_SECURE=false`; trust Bridge's certificate with `NODE_EXTRA_CA_CERTS=<exported cert>`
(preferred) rather than turning off certificate checks; the Bridge password, not the Proton account password.
Provider table rows: 163.com, Proton Mail Bridge.

## Tests

- A server advertising ID receives exactly `name` and `version`; a server without ID gets no ID command.
- `SMTP_SAVE_SENT=auto` with a server whose ID name is "Proton Mail Bridge" → `skipped (provider files sent mail
  itself)`; with another name → the copy is saved.

## Review
