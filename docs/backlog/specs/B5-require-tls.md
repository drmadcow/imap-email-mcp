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

Findings (2026-12-11, imapflow 2.12.2, nodemailer 10.6.6, against the test mocks):

- imapflow with `secure: false, doSTARTTLS: true` and no STARTTLS capability throws `Server does not support
  STARTTLS` with `tlsFailed: true`, after CAPABILITY and before LOGIN (the server saw no LOGIN). A failed handshake
  (an untrusted certificate) also throws with `tlsFailed: true`, before LOGIN. `doSTARTTLS: true` with `secure: true`
  is a misconfiguration error, so it is set only when `IMAP_TLS=false`; with `IMAP_REQUIRE_TLS=false` it is left
  unset (imapflow's opportunistic STARTTLS, the 2.0 behaviour).
- nodemailer with `requireTLS: true` sends STARTTLS even when EHLO doesn't list it; smtp-server without it answers
  500 and nodemailer fails with code `ETLS`, command `STARTTLS`, message `Error upgrading connection with STARTTLS:
  500 Error: command not recognized`, before AUTH. A failed handshake comes as `ESOCKET` (command `CONN`, e.g.
  `certificate has expired`, with Node's certificate code in `originalCode`: smtp-server's built-in certificate is
  self-signed and has expired, so the passing test needs `SMTP_TLS_REJECT_UNAUTHORIZED=false`), also before AUTH.
  With a plain-text start the STARTTLS upgrade is the only handshake, so that error is reported as a failed STARTTLS
  (review step 1, F1); any other socket error (e.g. a refused connection) is passed on as it is. hoodiecrow's bundled
  certificate is self-signed too (valid to 2126), so both certificate tests stay untrusted if a package renews it.
- With `requireTLS`, an EHLO the server rejects is not retried as HELO: nodemailer fails with `ECONNECTION` (`EHLO
  failed but HELO does not support required STARTTLS`), passed on as it is (stricter, as the goal wants; untested).
- Design within the goal: the "did not offer" message is given when the IMAP capability list lacks STARTTLS, or when
  the SMTP server answered STARTTLS with a refusal; any other required-STARTTLS failure says `STARTTLS with the ...
  server failed (<reason>)`. The SMTP messages say "neither the password nor the message was sent".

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

### B5 review (PR #6), step 1

| Finding | Outcome |
|---|---|
| F1: an SMTP certificate failure (nodemailer `ESOCKET`, command `CONN`) passed on raw, not as "STARTTLS with the SMTP server failed (...)"; that branch was unpinned | Fixed: with a required STARTTLS, `ESOCKET` whose `originalCode` is a Node certificate code (`TLS_CERT_ERROR`) gets the "failed (...)" message (the upgrade is the only handshake on a plain start); `refused` now also requires `ETLS`. Test "a STARTTLS that fails (an untrusted certificate)" asserts the whole prefix (red on the old code); new guard "a connection that never reached STARTTLS keeps its own error" (refused port not relabelled). Step-0 note updated |
| F2: the README rows don't say the two settings accept only `true`/`false` | Fixed: both README rows and the `.env.example` comments say so |
| F3: the certificate tests rely on the fixtures' certificates being untrusted by accident (expiry) | Partly wrong: both bundled certificates are self-signed (issuer = subject, checked; hoodiecrow's is valid to 2126), so a renewal stays untrusted. Fixed what was fragile: the SMTP test no longer matches the phrase "certificate" in a raw library message but the setting's message (F1), whose reason covers expired and self-signed alike; the IMAP test already matched any reason. Recorded in step 0 |
| F4: two idioms for "use the default" (`defaults()` and `SMTP_REQUIRE_TLS: ''`), and `envFor` silently disables both | Fixed: one helper `tlsEnv(env, set)` drops both and adds what a test names; `smtpEnv` builds the SMTP tests' env with it; comment at `envFor` points to it |

#### Leftover nits (fix check 1)

- N1: `server.js:865` the SMTP "STARTTLS ... failed" message (and IMAP's, `server.js:269`) attaches the refusal advice; for a certificate failure name `SMTP_TLS_REJECT_UNAUTHORIZED`/`IMAP_TLS_REJECT_UNAUTHORIZED` (self-signed) instead.
- N2: `README.md:122`, `:129`, `.env.example:15`, `:25` "only true/false" / "any other value stops the server": say any case and surrounding spaces are accepted.
- N3: `test/server.test.js:1347` the "keeps its own error" guard asserts only "not STARTTLS"; also match the connection's own error (e.g. `/ECONNREFUSED/`).
- N4: `server.js:859` the certificate mapping could also require `err.command === 'CONN'` to state the intent in code.
