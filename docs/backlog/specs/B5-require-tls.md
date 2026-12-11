# B5 — Require TLS on STARTTLS connections

## Goal

When a connection starts in plain text (`SMTP_SECURE=false`, `IMAP_TLS=false`, e.g. ports 587 and 143), the password
is never sent unless the connection has upgraded to TLS. Today both are opportunistic: a server (or a
man-in-the-middle) that doesn't offer STARTTLS gets the password in clear.

## Configuration

- `SMTP_REQUIRE_TLS` (default **true**): with `SMTP_SECURE=false`, nodemailer's `requireTLS: true`.
- `IMAP_REQUIRE_TLS` (default **true**): with `IMAP_TLS=false`, imapflow's `doSTARTTLS: true`.
- Either set to `false` allows a plain-text connection (a local test server). With `SMTP_SECURE`/`IMAP_TLS` true they
  have no effect (TLS from the start).
- Values other than `true`/`false` are a startup error.

## Step 0

- Confirm imapflow's `doSTARTTLS: true` refuses to log in when the server doesn't offer STARTTLS, and nodemailer's
  `requireTLS` likewise; note the exact error each gives.

## Behaviour

- A refused connection is an error naming the setting: "The IMAP server did not offer STARTTLS, so the password was
  not sent. Use IMAP_TLS=true (port 993), or set IMAP_REQUIRE_TLS=false only for a trusted local server."
- The existing test suite sets both to `false` (its mock servers run without TLS); new tests cover the default.

## Tests

- IMAP: hoodiecrow without the STARTTLS plugin + default → the error above, and the server never saw LOGIN (a plugin
  records commands). With the STARTTLS plugin (its bundled certificate, `IMAP_TLS_REJECT_UNAUTHORIZED=false`) →
  works.
- SMTP: smtp-server with STARTTLS disabled + default → refused before AUTH; with STARTTLS enabled (its built-in
  certificate, `SMTP_TLS_REJECT_UNAUTHORIZED=false`) → sends.
- `=false` allows the plain connection; an invalid value is a startup problem.

## Docs

README rows; the Outlook provider row (port 587) notes STARTTLS is required by default. "What changed": **breaking**
for plain-text servers, with the setting that restores it.

## Review
