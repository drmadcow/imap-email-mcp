# B11 — Provider compatibility: IMAP ID and Proton Mail Bridge

## Goal

Work with providers that need the client to identify itself (163.com and other NetEase servers refuse SELECT
otherwise), and with Proton Mail Bridge without manual Sent-folder settings.

## Step 0

- Read imapflow's `clientInfo` option and when it sends ID (automatically after login when the server advertises ID,
  or only on request). Record it here.
- Check hoodiecrow's ID plugin: can a test see what the client sent, and can it return a configurable server ID?

Findings (2026-12-12, imapflow 2.12.2, hoodiecrow-imap as locked):

- imapflow sends ID **by itself** in `startSession`: after STARTTLS when the server advertises `ID`, and again after
  LOGIN if the first answer had fewer than two fields; never when `ID` isn't advertised. The fields are its
  `clientInfo`, which merges `options.clientInfo` over defaults that include `vendor: "Postal Systems"` and a
  `support-url`. An empty value is dropped from the command (`formatValue` gives `''`, then the entry is filtered),
  so the client passes `clientInfo: { name, version: VERSION, vendor: null, 'support-url': null }` and no explicit ID
  call is needed. The server's answer becomes `client.serverInfo` (lower-cased keys, prototype names skipped), or
  stays `null` without ID.
- hoodiecrow's `ID` plugin answers with `options.id` (e.g. `{ name: 'Proton Mail Bridge' }`), NIL without it. A test
  plugin wrapping the `ID` handler sees the parsed field list the client sent; without the `ID` plugin the capability
  isn't advertised, so a recording handler shows whether the client sent ID anyway.
- Design within the goal: `sentCopySkipped(config, client)` takes the IMAP connection that would write the copy.
  `send_email` first decides on the config alone (no IMAP connection for `false` or a Gmail/Outlook host), then again
  on the connection it opens for the copy; `send_draft` decides on its own connection. The server's ID name is tested
  only for "proton", case-insensitively, on its first 200 characters, and is never put in a result.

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
