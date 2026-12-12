# IMAP Email MCP Server

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that provides email capabilities to Claude Code, Claude Desktop, Cursor, and other MCP-compatible AI tools. Connect to any IMAP/SMTP email provider to read, search, compose, and manage emails directly from your AI assistant.

> **This is a fork** of [jdickey1/imap-email-mcp](https://github.com/jdickey1/imap-email-mcp) with safety and correctness fixes (see [What changed in 2.0](#what-changed-in-20)). The npm package `imap-email-mcp` is the original, so `npx -y imap-email-mcp` does **not** run this fork. Run it from a clone (below) or with `npx -y github:drmadcow/imap-email-mcp`.

> **Safe by default:** sending mail and permanent deletion are off until you turn them on (`ALLOW_SEND`, `ALLOW_PERMANENT_DELETE`). An AI assistant that reads your email also reads text written by strangers, and that text can try to instruct it. Keep send/delete behind your MCP client's approval prompt even when enabled.

## Trust, but verify

An MCP server or plugin runs on your computer with your permissions, and this one also holds your email password. Don't install it, or any other MCP server, plugin or skill, on trust alone: not because it has stars, is on npm, or is listed in a directory. That includes this project.

Before installing, have Claude review the code. For example, in Claude Code:

> Review https://github.com/drmadcow/imap-email-mcp before I install it. Check what it sends where, what it can do to my mailbox and files, whether email content could trick you into harmful actions, and whether its dependencies have known vulnerabilities.

A good review reads the actual source rather than the README. It should also confirm that what you're about to run is that same code. A package published to npm can differ from its GitHub repository, and the original `imap-email-mcp` on npm is not this fork. Re-check after updates, because a server you reviewed once can change.

The review that produced this fork found a delete that could empty a whole folder, header injection, and 20+ known vulnerabilities in its dependencies. None of these were visible from the README.

## Quick Start

Clone and install once:

```bash
git clone https://github.com/drmadcow/imap-email-mcp.git
cd imap-email-mcp
npm install
```

The examples below run `node /path/to/imap-email-mcp/index.js`; use the full path of your clone.

### Claude Code (CLI)

**Important:** Claude Code CLI uses `claude mcp add`, not config files.

First save the mail password in your OS credential store, from the folder of your clone (the script asks for it without echo, so it never reaches your shell history; see [Keeping your password out of the config](#keeping-your-password-out-of-the-config)):

```bash
./save-password.sh imap-email-mcp                                                # macOS, Linux
powershell -NoProfile -ExecutionPolicy Bypass -File save-password.ps1 imap-email-mcp   # Windows
```

Then add the server with the credential's name, not the password:

```bash
claude mcp add imap-email -s user \
  -e IMAP_USER=you@example.com \
  -e IMAP_PASSWORD_CREDENTIAL=imap-email-mcp \
  -e IMAP_HOST=imap.example.com \
  -- node /path/to/imap-email-mcp/index.js
```

> **Warning:** `-e IMAP_PASSWORD='your-app-password'` instead also works, but the password then sits in your shell's history and in plain text in Claude Code's config. If you use it, wrap a password with special shell characters (`%`, `^`, `*`, `$`, `!`, etc.) in single quotes, and clear the line from your history afterwards.

> **Sending through another host:** with `ALLOW_SEND=true` and an `SMTP_HOST` that isn't `IMAP_HOST` (Gmail's `smtp.gmail.com`, say), also pass `-e SMTP_PASSWORD_CREDENTIAL=imap-email-mcp` (the same name is fine): the IMAP password is never sent to another host on its own.

> **Note:** Restart Claude Code after adding an MCP for the new tools to become available.

Verify with:
```bash
claude mcp list
claude mcp get imap-email
```

Remove with:
```bash
claude mcp remove imap-email -s user
```

### Cursor

Add new MCP server:
- **Name:** `imap-email`
- **Type:** `command`
- **Command:** `node /path/to/imap-email-mcp/index.js`

Then set environment variables in Cursor's MCP settings:
```
IMAP_USER=your-email@example.com
IMAP_PASSWORD=your-app-password
IMAP_HOST=imap.example.com
```

### Claude Desktop

Add to your config file:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "imap-email": {
      "command": "node",
      "args": ["/path/to/imap-email-mcp/index.js"],
      "env": {
        "IMAP_USER": "your-email@example.com",
        "IMAP_PASSWORD": "your-app-password",
        "IMAP_HOST": "imap.example.com"
      }
    }
  }
}
```

## Features

- **Read emails** - List and read emails from any folder, without marking them read
- **Search** - Search by subject, sender, recipient, body, date and unread status
- **Compose** - Create and update drafts, including threaded replies (reply-all, with the original quoted), signed from a signature file you edit
- **Organize** - Move emails between folders, mark read/unread and flagged
- **Delete** - Move to Trash (permanent deletion only when enabled)
- **Attachments** - Optional (`ATTACHMENT_DIR`): save an email's attachments into one folder you chose, never overwriting anything, and attach files to drafts and sent mail only from that folder's `outbox/`, by name; no tool takes a path
- **Send** - Optional (`ALLOW_SEND=true`): send a new email, or send a draft you reviewed exactly as saved; copies sent mail to your Sent folder
- **Multi-provider support** - Gmail, Outlook, Yahoo, Fastmail, 163.com, Proton Mail Bridge, Dovecot/cPanel hosts and any standard IMAP provider; Drafts/Sent/Trash are found by their SPECIAL-USE flags

## Configuration

### Required Environment Variables

| Variable | Description |
|----------|-------------|
| `IMAP_USER` | Your email address |
| `IMAP_PASSWORD` | App password (not your main password!) |
| or `IMAP_PASSWORD_CREDENTIAL` | Instead of `IMAP_PASSWORD`: the name of a credential in Windows Credential Manager, the macOS Keychain or the Linux Secret Service keyring that holds the password; see [Keeping your password out of the config](#keeping-your-password-out-of-the-config). Setting both is a startup error |
| `IMAP_HOST` | IMAP server hostname |

### Optional Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `IMAP_PORT` | `993` | IMAP port |
| `IMAP_TLS` | `true` | Use TLS from the start (`false` = plain connection upgraded with STARTTLS, e.g. port 143) |
| `IMAP_REQUIRE_TLS` | `true` | With `IMAP_TLS=false`: log in only after STARTTLS, so a server (or an attacker in between) that doesn't offer it gets an error, not your password. `false` allows a plain-text connection: only for a trusted local server. Only `true` or `false`, in any case and with spaces around it allowed (` FALSE ` is `false`); any other value stops the server at startup. No effect with `IMAP_TLS=true` |
| `IMAP_TLS_REJECT_UNAUTHORIZED` | `true` | Set `false` only for a server with a self-signed certificate |
| `IMAP_CONNECTION_TIMEOUT` | `15000` | Milliseconds to wait for the IMAP server to connect (the 1.x name `IMAP_AUTH_TIMEOUT` still works) |
| `IMAP_SOCKET_TIMEOUT` | `300000` | Milliseconds without any data before a stalled IMAP command is given up |
| `SMTP_HOST` | Same as IMAP_HOST | SMTP server hostname. When it isn't `IMAP_HOST` (compared without case), SMTP never gets the IMAP password: set `SMTP_PASSWORD` or `SMTP_PASSWORD_CREDENTIAL` (with `ALLOW_SEND=true`, the server doesn't start without one) |
| `SMTP_PORT` | `465` | SMTP port |
| `SMTP_SECURE` | `true` | Use TLS from the start (`false` = plain connection upgraded with STARTTLS, e.g. port 587) |
| `SMTP_REQUIRE_TLS` | `true` | With `SMTP_SECURE=false`: authenticate and send only after STARTTLS, so a server that doesn't offer it gets an error, not your password or the message. `false` allows a plain-text connection: only for a trusted local server. Only `true` or `false`, in any case and with spaces around it allowed (` FALSE ` is `false`); any other value stops the server at startup. No effect with `SMTP_SECURE=true` |
| `SMTP_USER` / `SMTP_PASSWORD` | IMAP values | SMTP login, if different (the IMAP password only when `SMTP_HOST` is unset or the same as `IMAP_HOST`) |
| `SMTP_PASSWORD_CREDENTIAL` | none | Instead of `SMTP_PASSWORD`: the name of a stored credential, as for `IMAP_PASSWORD_CREDENTIAL` (it may be the same name). Without either, SMTP uses the IMAP password, but only when `SMTP_HOST` is unset or the same as `IMAP_HOST`. Setting both is a startup error |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `true` | Set `false` only for an SMTP server with a self-signed certificate |
| `EMAIL_FROM` | `SMTP_USER` or `IMAP_USER` | From header, e.g. `"Your Name <you@example.com>"` |
| `ALLOW_SEND` | `false` | `true` adds the `send_email` and `send_draft` tools |
| `ALLOW_PERMANENT_DELETE` | `false` | `true` lets `delete_email` remove mail for good (`permanent: true`) |
| `SMTP_SAVE_SENT` | `auto` | Copy sent mail to Sent: `auto` skips Gmail and Outlook/Office 365 (by `SMTP_HOST`) and [Proton Mail Bridge](#proton-mail-bridge) (by the IMAP server's ID), which file it themselves; `true` always, `false` never |
| `IMAP_DRAFTS_FOLDER` / `IMAP_SENT_FOLDER` / `IMAP_TRASH_FOLDER` | auto-detected | Folder path, if detection picks the wrong one |
| `MAX_BODY_CHARS` | `20000` | Default window for `get_email`/`get_draft` text and HTML, in characters (100 to 100,000) |
| `SIGNATURE_FILE` | none | Absolute path of a UTF-8 text file (at most 10 KB, not inside `ATTACHMENT_DIR`) appended as your signature to new mail and replies; see [Signature](#signature) |
| `ATTACHMENT_DIR` | none | Absolute path of an existing folder for attachments; adds `list_attachments` and `download_attachment`, and the `attachments` argument of `create_draft`, `update_draft` and `send_email`. The server creates `outbox/` and `received/` in it; see [Attachments](#attachments) |
| `MAX_ATTACHMENT_BYTES` | `26214400` (25 MiB) | The largest attachment `download_attachment` saves, and the largest file attached from `outbox/`, in bytes (at most 104,857,600, 100 MiB); a larger download is refused and the others are still saved, a larger file to attach stops the call. Each one is held in memory until it is complete. Files attached from `outbox/` come to at most 25 MiB per message whatever this says, so a value above that only raises the download limit |
| `MAX_RECEIVED_BYTES` | `1073741824` (1 GiB) | The most `received/` may hold, in bytes: `download_attachment` refuses an attachment that would take it over this (or over 10,000 files); one call saves at most 256 MiB. Remove files from `received/` to make room |

### Keeping your password out of the config

`IMAP_PASSWORD` sits in plain text in your MCP client's config file. Instead, store the password in your operating system's credential store and give the server only its name:

1. From the folder of your clone, save it under a name of your choice (here `imap-email-mcp`). The script asks for the password twice without echo (it is never a command-line argument), saves it, checks it can be read back without printing it, and prints the setting to use (as a JSON string, for the client's config file):
   - **Windows** (Credential Manager, a Generic credential):
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File save-password.ps1 imap-email-mcp
     ```
   - **macOS** (Keychain; `security` asks for the password itself) and **Linux** (Secret Service, e.g. GNOME Keyring or KWallet; needs `secret-tool`, package `libsecret-tools` on Debian/Ubuntu, `libsecret` on Fedora/Arch):
     ```bash
     ./save-password.sh imap-email-mcp
     ```
2. In the MCP client's config, replace `IMAP_PASSWORD=...` with `IMAP_PASSWORD_CREDENTIAL=imap-email-mcp`. For a name with spaces, quotes, a backslash or a control character, copy the JSON line the script printed into the client's JSON config as it is (it is already escaped); in a shell command such as `claude mcp add -e`, quote the name for that shell. For a separate SMTP password, save a second one and set `SMTP_PASSWORD_CREDENTIAL`; otherwise SMTP uses the IMAP password, but only when `SMTP_HOST` is unset or the same host as `IMAP_HOST`. For a provider with its own SMTP host (Gmail, Outlook, Yahoo, ...) set `SMTP_PASSWORD_CREDENTIAL` to the same name.
3. To delete it: the same command with `--remove`.

How it works:

- The server reads the credential **once at startup**, with a fixed command run without a shell: on Windows `powershell.exe` (from `%SystemRoot%`, which must be a drive path such as `C:\Windows`) calling `CredReadW`, with the name passed in an environment variable; on macOS `/usr/bin/security find-generic-password -s <name> -a imap-email-mcp -g`; on Linux `secret-tool lookup service <name> application imap-email-mcp`, from `/usr/bin`, `/usr/local/bin` or `/run/current-system/sw/bin` (never found through `PATH`). The command never gets `IMAP_PASSWORD` or `SMTP_PASSWORD` in its environment. The password is then held only in memory: it never appears in a log, an error, a tool result or a command line. No native module is installed.
- **Only a credential marked as made for this server is read** (since 2.1.1): on Windows its user name is `imap-email-mcp`, on macOS its account is `imap-email-mcp`, on Linux its attribute `application` is `imap-email-mcp`. The scripts set that mark. Another program's credential under the same name (a Git Credential Manager token, say) is never read, so a config that names it can't send it to a mail server as your password; Windows says so in the error (`its user name is not imap-email-mcp`), and on macOS and Linux it reads as not found.
- If the credential can't be read (missing, a locked keyring that isn't unlocked within 30 seconds, `secret-tool` not installed), the server stops at startup with an error naming the variable and the credential, never the value.
- The value is used exactly as stored, a trailing newline included. On macOS the server reads the `password:` line of `security -g`, which shows any password with a byte outside printable ASCII as hex (`0x...`): that is decoded, so a non-ASCII password works (`-w` would print it as bare hex, which can't be told from a password that is itself hex). On Windows the value must be UTF-16 text, as `cmdkey`, the Control Panel and `save-password.ps1` store it; another encoding (an odd number of bytes, a broken character) is refused at startup, never decoded into the wrong password.
- **A credential you create by hand** must carry the mark too:
  - Windows: a **Generic** credential whose address is the name and whose user name is `imap-email-mcp`: `cmdkey /generic:imap-email-mcp /user:imap-email-mcp /pass` (it asks for the password), or in Control Panel > Credential Manager > Windows Credentials > Add a generic credential. To mark one you made before 2.1.1, edit it there and set its user name to `imap-email-mcp`, or make it again.
  - macOS: `security add-generic-password -s imap-email-mcp -a imap-email-mcp -w` (as the last option, `-w` makes `security` ask for the password). An item with another account isn't read: delete it and add it again with `-a imap-email-mcp`.
  - Linux: `secret-tool store --label="imap-email-mcp" service imap-email-mcp application imap-email-mcp` (it asks for the password). An item without the `application` attribute isn't read: store it again with it.
- The scripts replace or remove only credentials they created themselves (`save-password.ps1` marks them with its comment and the user name `imap-email-mcp`, `save-password.sh` with its account or `application` attribute, `imap-email-mcp`), and refuse a name another program's credential already uses.
- With standard input redirected, `save-password.ps1` and (on Linux) `save-password.sh` read the password as one line from it, for scripted setups. Windows PowerShell 5.1 pipes text to a program as ASCII (`$OutputEncoding`), so a piped password's non-ASCII characters arrive as `?`: `save-password.ps1` warns when a piped password holds a `?`. Type the password at the prompt, or set `$OutputEncoding = New-Object System.Text.UTF8Encoding $false` before piping.
- The name may not start with `-` or hold a NUL character; leading and trailing spaces are trimmed.
- This protects the password in the config file and backups of it. Any program running as you can still read your credential store, as it can read the config file.

### Provider Settings

| Provider | IMAP_HOST | SMTP_HOST | Notes |
|----------|-----------|-----------|-------|
| **Gmail** | `imap.gmail.com` | `smtp.gmail.com` | [Create App Password](https://myaccount.google.com/apppasswords) |
| **Outlook** | `outlook.office365.com` | `smtp.office365.com` | Use port 587, SMTP_SECURE=false (STARTTLS, required by default: `SMTP_REQUIRE_TLS`) |
| **Yahoo** | `imap.mail.yahoo.com` | `smtp.mail.yahoo.com` | Generate App Password in settings |
| **Fastmail** | `imap.fastmail.com` | `smtp.fastmail.com` | App Password from Privacy & Security |
| **iCloud** | `imap.mail.me.com` | `smtp.mail.me.com` | [Generate App Password](https://appleid.apple.com/) |
| **163.com** (NetEase) | `imap.163.com` | `smtp.163.com` | Turn on IMAP/SMTP in the web mail's settings and use the authorization code it gives as the password. The server refuses to open folders for a client that doesn't identify itself; this one does (see below) |
| **Proton Mail Bridge** | `127.0.0.1` | `127.0.0.1` | Ports 1143 and 1025, `IMAP_TLS=false`, `SMTP_SECURE=false`; see [Proton Mail Bridge](#proton-mail-bridge) |

Where `SMTP_HOST` is another host than `IMAP_HOST` (every row but Proton Mail Bridge), sending (`ALLOW_SEND=true`) needs `SMTP_PASSWORD` or `SMTP_PASSWORD_CREDENTIAL` (the same credential name as `IMAP_PASSWORD_CREDENTIAL` is fine): the IMAP password is never sent to another host on its own.

When the IMAP server advertises `ID` (RFC 2971), the client identifies itself as `imap-email-mcp` and its version, and sends nothing else (no vendor, operating system, user or host). The server's own ID is used only to recognise Proton Mail Bridge for `SMTP_SAVE_SENT=auto` (an ID name that starts with "proton", in any case, after any leading spaces); it is never shown to the assistant.

### Proton Mail Bridge

[Proton Mail Bridge](https://proton.me/mail/bridge) runs on your computer and serves your Proton mailbox over IMAP and SMTP on `127.0.0.1`:

| Variable | Value |
|----------|-------|
| `IMAP_HOST` / `SMTP_HOST` | `127.0.0.1` |
| `IMAP_PORT` / `IMAP_TLS` | `1143` / `false`: a plain start upgraded with STARTTLS, which is required by default (`IMAP_REQUIRE_TLS`) |
| `SMTP_PORT` / `SMTP_SECURE` | `1025` / `false`: STARTTLS as well, required by default (`SMTP_REQUIRE_TLS`) |
| `IMAP_USER` / `IMAP_PASSWORD` | The username and the **Bridge password** Bridge shows for the account, not your Proton account password (or store it with `IMAP_PASSWORD_CREDENTIAL`) |
| `NODE_EXTRA_CA_CERTS` | Path of Bridge's certificate, exported from Bridge's settings (PEM), so Node trusts it |

Bridge's certificate is self-signed. Trusting it with `NODE_EXTRA_CA_CERTS` (set with the other variables in your MCP client's config; Node reads it at startup) keeps certificate checks on; prefer it to `IMAP_TLS_REJECT_UNAUTHORIZED=false`/`SMTP_TLS_REJECT_UNAUTHORIZED=false`, which accept any certificate. Bridge files sent mail in Sent itself, so with `SMTP_SAVE_SENT=auto` no copy is added (`sent_copy: "skipped (provider files sent mail itself)"`). The skip relies on Bridge naming itself in its IMAP ID; if `sent_copy` still says `saved to …` and Sent shows each message twice, set `SMTP_SAVE_SENT=false`.

## Available Tools

| Tool | Description |
|------|-------------|
| `list_folders` | List folders with their special use (Drafts, Sent, Trash...) |
| `list_emails` | Most recently received emails in a folder; `unseen_only`, `since_date` and `before_date` combine. Each has `seen`, `flagged`, `has_attachments` and a `preview` (up to 160 characters of its text; `previews: false` leaves it out) |
| `get_email` | Read one email (text, optional HTML, attachments with an `index`, embedded images marked `embedded: true`); long bodies are read in windows (`max_chars`, `offset`, and `html_offset` for the HTML); an email over 50 MiB is refused (its attachments can still be saved with `download_attachment`); does not mark it read |
| `search_emails` | Search by subject, from, to, body, `text` (anywhere), dates, unread, `flagged`, `has_attachment`; `all_folders: true` searches every folder except Trash and Junk. Results as in `list_emails` |
| `list_drafts` | List drafts, with the same fields as `list_emails` |
| `get_draft` | Read one draft, with its HTML; attachments as in `get_email` |
| `create_draft` | New draft; `reply_to_uid` makes it a threaded reply that quotes the original's text (`quote_original: false` to leave it out); `reply_all: true` also addresses the original's To and Cc, leaving out your own addresses; signed from `SIGNATURE_FILE` when set (`signature: false` to leave it out); `attachments` attaches files from `outbox/` by name (only with `ATTACHMENT_DIR`) |
| `update_draft` | Replace a draft (only a message flagged `\Draft`); omitted fields keep their values, recipients, Reply-To and attachments included; a new body gets the signature unless it already has one; `attachments` replaces the draft's attachments with files from `outbox/` (`[]` removes them) |
| `move_email` | Move one email, or many (`uids`, up to 200), to another folder; each UID's outcome is reported |
| `mark_email` | Mark one email, or many (`uids`, up to 200), read/unread, flagged/unflagged |
| `delete_email` | Move one email to Trash (`permanent: true` only with `ALLOW_PERMANENT_DELETE`) |
| `list_attachments` | The files in the attachment folder's `outbox/` and `received/`: name, size, modified, newest first, at most 500 each (`*_total` and `*_truncated` when there are more; `outbox_not_attachable` counts outbox files that can never be attached, left out) (only with `ATTACHMENT_DIR`) |
| `download_attachment` | Save one attachment (`index` from `get_email`) or every attachment (not embedded images, body text parts or signatures) into `received/`, under a safe name made from its filename, marked as downloaded from the internet, `risky: true` for a type that runs code; never overwrites; does not mark the email read (only with `ATTACHMENT_DIR`) |
| `send_email` | Send now, optionally as a threaded reply with `reply_all` and `quote_original` as in `create_draft`; signed like `create_draft`, and so is its Sent copy; `attachments` as in `create_draft`; `accepted` and `rejected` list the recipient addresses the SMTP server took and refused (only with `ALLOW_SEND`) |
| `send_draft` | Send a saved draft (only a message flagged `\Draft`) exactly as written, its attachments as saved (only the `Date` changes; `Bcc` stays off the headers sent), then remove it from Drafts; `accepted` and `rejected` as for `send_email` (only with `ALLOW_SEND`) |

Every `uid` must be a single message UID; ranges such as `1:*` are rejected.

**Many at once.** `mark_email` and `move_email` take `uids`, a list of 1 to 200 UIDs, instead of `uid` (give one or the other). Each entry must be a single UID (an error names the bad entry's position, and nothing is changed), and duplicates count once. UIDs not in the folder are skipped and listed in `not_found` (none found is an error). The change is made one message at a time, so each UID's outcome is its own: `mark_email` returns `updated`, `not_found`, `flags_added` and `flags_removed` (the changes asked for, made on the `updated` UIDs), plus, when any, `not_updated` (the server refused a change, or the connection was lost during it; the other change may have been made) and `not_attempted` (the connection was lost first), both safe to mark again; `move_email` returns `moved`, `not_found`, `new_uids` (old UID to new, or `null` without UIDPLUS) and `source_message` per UID, plus, when any, `partial: true` with `partial_uids` (copied but still in the source folder: do not retry those), `failed` (a reason per UID: "nothing changed" where the server refused it, or "its state is unknown" where the connection was lost during it, so check both folders before retrying that one) and `not_attempted` (the connection was lost first). `delete_email` stays one message at a time.

**Listing and search.** Previews are read without marking anything read: the folder is opened read-only and at most 4 KB of the first text part (text/plain, else the HTML's text) is fetched per message. They are the sender's text, like the rest of an email. An attachment is any part that isn't the body text, except an image with a Content-ID inside `multipart/related` (shown in the HTML), which `get_email` and `get_draft` list as `embedded: true` and `has_attachments` doesn't count; likewise a further `text/plain` or `text/html` part with no filename that isn't marked attachment (a mailing list's footer, Apple Mail's HTML split around an image), listed as `body_part: true` (its text is part of the body), and a signed message's signature (`application/pkcs7-signature`, `application/pgp-signature` in `multipart/signed`), listed as `signature: true`. Each keeps its `index`, so a real attachment's index is the same as in 2.1.0 (`has_attachments` is left out for a message whose structure the server doesn't give, and `get_email`/`get_draft` then list mailparser's attachments without `index` or `embedded`, so an embedded image shows as an attachment). IMAP can't search for attachments, so `has_attachment` checks the newest matches' structure, at most 2,000 per call; the result gives `scanned` (and `scan_limit_reached: true` when the cap stopped it, and, only when there are any, `structure_unavailable: <n>` for the messages the server gave no structure for, which are neither listed nor ruled out) instead of `total_matches`. `all_folders` searches up to 100 selectable folders, INBOX first, skipping Trash and Junk (`folder_limit_reached: true` when there were more); the results carry their `folder`, are merged newest first by received date (each folder gives its `limit` most recently arrived matches, by UID, so a message moved into a folder later can stand in for a newer one there), and a message in several folders (same Message-ID, as with Gmail labels) is listed once (`duplicates_skipped` counts the copies left out, while `total_matches` adds up each folder's matches, so such a message counts once per folder). A folder that can't be searched is listed in `folders_failed`. With `has_attachment` the 2,000 cap is spent folder by folder, INBOX first, and `folders_not_scanned` lists the folders it never reached. A one-folder `list_emails` or `search_emails` result names its `folder`.

**Replies.** With `reply_to_uid`, To is the original's Reply-To (or From); `reply_all: true` adds its To, and Cc gets its Cc. Your own addresses (the address in `EMAIL_FROM`, `SMTP_USER` and `IMAP_USER`) are left out and each address appears once; if only Cc is left, its first address moves to To. An explicit `to` or `cc` replaces that computed field (a blank one counts as not given); in a reply to your own message where only an explicit `cc` is left, its first address moves to To. When the computed To is the original's Reply-To and that isn't its From, the result has `reply_to_differs: { from, reply_to }`: the sender chose where your reply goes, so check it. Recipients come from the original's address headers, never from its text or display names. The original's plain text is quoted below your body (`On <date>, <sender> wrote:`, each line prefixed `> `, at most 50,000 characters, counted as Unicode code points); with `html`, the same text is added as escaped HTML (the attribution in a `<p>`, the text in a `<blockquote>`). The original's HTML is never copied, so its remote images and scripts stay out of your mail.

### Signature

Set `SIGNATURE_FILE` to a UTF-8 text file (at most 10 KB) and `create_draft` and `send_email` append it to every message, new mail and replies:

- Plain text: your body, a blank line, `-- ` (the standard delimiter, with its trailing space), then the signature. With `html`, the HTML gets `<br><br>-- <br>` and the signature HTML-escaped, its line breaks as `<br>`.
- In a reply the order is your body, the signature, then the quoted original, so the signature sits under what you wrote rather than at the end of the thread.
- The file is read on every compose, so edits apply without a restart. Its CRLF or LF line breaks follow the body's, a leading BOM and trailing newlines are dropped, and an empty file means no signature.
- `signature: false` leaves it out of one message. `update_draft` with a new `body` (or `html`) appends it unless that body already holds the block this server writes: `-- ` then the current signature's lines, or the draft's own block as saved (everything after its last `-- ` line; in HTML, after its last `<br>-- <br>`). So editing a draft's own text never stacks signatures, even after the file changed: the draft keeps the signature it was written with until you replace it in the body. A `-- ` line of your own, or the signature's lines without the `-- ` line above them, is your text: the body is signed. The one exception is the saved draft's own last `-- ` line: a draft saved without a signature whose text has a `-- ` line counts what follows it as its block, so a new body that keeps that part unchanged gets no signature. Without a new body (or `html`) the saved part is kept as is, never signed, so a new `body` with a kept `html` (or the reverse) can carry two different signatures after the file changed. `send_draft` sends the draft as saved and adds nothing.
- The path is your setting only: no tool argument or email content can choose it. At startup a missing, unreadable, non-UTF-8 or over-10 KB file stops the server; if the file goes missing later, a compose is an error naming `SIGNATURE_FILE` (not its path), and nothing is saved or sent without the signature.
- The path must be absolute (since 2.1.1): a relative one would be read from whatever folder the client starts the server in, so a cloned repository holding a file of that name could sign every email. `~` is not expanded. The file may not be inside `ATTACHMENT_DIR`, so a downloaded attachment can never become your signature. It is opened once and checked and read through that handle (at most 10 KB and one byte are read; a FIFO never blocks).

### Attachments

Set `ATTACHMENT_DIR` to the absolute path of a folder you created for attachments. The attachment tools read and write files only there:

```
<ATTACHMENT_DIR>/
  outbox/     the only files the server will ever attach to mail: ones you put here yourself
  received/   download_attachment saves attachments here
```

- The server never creates `ATTACHMENT_DIR` itself, so a typo stops it at startup instead of making a new folder; it creates `outbox/` and `received/` inside it if they are missing. All three must be real folders, not symbolic links or junctions, or the server doesn't start. Their real paths are fixed at startup: if `received/` is later moved, removed or replaced by a link, downloads stop with an error until you put the real folder back at the same path (the server takes it again) or fix `ATTACHMENT_DIR` and restart.
- No tool takes a path. `download_attachment { uid, folder?, index? }` saves one attachment (`index` from `get_email`, embedded images, body text parts and signatures included) or, without `index`, every attachment that isn't one of those (at most 100 are tried per call, refused and failed ones included; the rest are reported as not attempted, to be saved by `index`). Each result gives `index`, the sender's `filename`, and `saved_as` (`received/<name>`, the name actually written) with `size`, or `refused` / `failed` with the reason; results never hold an absolute path.
- The saved name comes from the attachment's filename, which the sender chose, so it is made safe first: Unicode-normalised (NFKC), only the part after the last `/` or `\`, without control or invisible characters and `<>:"|?*` (so no drive letter, `..`, UNC path or `file:stream`), without leading dots and spaces or trailing dots and spaces, at most 150 characters (and 200 bytes) keeping the extension, and `_` before a Windows device name (`CON`, `NUL`, `COM1`, ... with any extension). A name with nothing left becomes `attachment-<index>` with an extension from the content type, but never one that runs code (`application/x-msdownload` gives `attachment-<index>`, not `.exe`). `../../evil.txt` is saved as `received/evil.txt`.
- **Executable types.** The sender's own extension is kept, but a saved name ending in a type that runs code when opened (`.exe`, `.scr`, `.js`, `.vbs`, `.ps1`, `.bat`, `.lnk`, `.url`, `.hta`, `.library-ms`, `.msi`, `.jar`, Office files with macros such as `.docm` and `.xlsm`, `.iso`, `.app`, `.pkg`, `.sh`, ...; the last extension counts, so `invoice.pdf.exe` is an `.exe`) gets `risky: true` in the result. Don't open such a file unless you expected it.
- **Marked as downloaded.** On Windows each saved file gets the Mark-of-the-Web (a `Zone.Identifier` stream, ZoneId=3, the Internet zone), so SmartScreen, Office's Protected View and its block on macros from the internet apply as to a browser download; on macOS it gets the `com.apple.quarantine` attribute (set with `/usr/bin/xattr`), so Gatekeeper checks it. Linux has no such mark. When the mark can't be written (a FAT/exFAT drive has no streams) the file is still saved and `mark_failed` gives the reason. Saved files are owner-only (`0600`, and `outbox/` and `received/` `0700` when the server creates them) where the system has file modes.
- **How much is kept.** `received/` holds at most `MAX_RECEIVED_BYTES` (1 GiB by default) and 10,000 files, and one call saves at most 256 MiB: an attachment past any of these is `refused` with the reason, and the others are still tried. Remove files from `received/` to make room.
- Nothing is overwritten: each file is created new (never through a link at that name), and a name in use gets ` (2)`, ` (3)`, ... before the extension, up to ` (1000)`.
- A file whose write fails is removed again, but only when the file at that name is provably the one the server created (same device and file id). On a file system that gives no file ids (FAT/exFAT, some network shares), or when another file has taken the name, it is left and the `failed` reason names it (`received/<name> was left: ...`), so you can remove an incomplete file yourself; the server never deletes a file it can't prove it created.
- An attachment over `MAX_ATTACHMENT_BYTES` (25 MiB by default) is refused; at most that many bytes (plus one) are downloaded, and each is held in memory until complete. An attachment whose part header (from the server) gives another transfer encoding than the message structure is not saved (`failed`), so a still-encoded file is never written. The email is read without being marked read.
- `list_attachments` lists the plain files directly in `outbox/` and `received/` (no subfolders or links), newest first, at most 500 each; a folder with more also gets `outbox_total` / `received_total` (how many there are) and `outbox_truncated` / `received_truncated: true`. A file in `outbox/` that can never be attached (see below: a hidden file such as `.env`, a device name, ...) is left out, and `outbox_not_attachable` counts those. An error names a folder (`outbox/`, `received/`) and a system error code, never an absolute path.
- Attachments are files from whoever sent the email: open them as you would any download, and don't let the assistant open or run one because an email says to.

**Attaching files (`outbox/` only).** `create_draft`, `update_draft` and `send_email` take `attachments`: a list of the bare names of files in `outbox/`, as `list_attachments` shows them (`["invoice.pdf"]`). Only files you put in `outbox/` yourself can ever be attached; a file in `received/` must be moved to `outbox/` first.

- A name is never a path: one with `/`, `\`, `:` (a drive or `file:stream`), a leading dot (`.env`, and so `.` and `..`), a trailing dot or space, a control character or a lone surrogate, one of `<>"|?*`, or a Windows device name (`CON`, `NUL`, `COM1`, ..., also in another form of the same letters, such as `COM¹` or full-width `ＣＯＮ`) is refused, as is one over 255 characters. `list_attachments` leaves such files out of its `outbox` list.
- The real name must pass the same rule: on Windows a short 8.3 name (`HIDDEN~1`) that reaches `.hidden` is refused. A file is attached under its real name (its own case, never a short name).
- The file must be a regular file directly in `outbox/`: a symbolic link, junction, folder or a file with another hard link (which could be a file kept elsewhere) is refused. It is checked by name, opened, checked again on the open file (the same file, still one link) and by its real path, then read from that open file, and the file at its real path must be that same open file (so `outbox/` swapped for a junction and back during the checks can't attach a file from elsewhere): a file swapped in after the checks is never what gets attached; one whose size changes while it is read (still being written) is refused. Each file is read once, before the message is built: what is saved, sent and copied to Sent is the same bytes.
- At most 10 files, each at most `MAX_ATTACHMENT_BYTES`, and the whole message at most 25 MiB (26,214,400 bytes) once encoded (base64 makes a file about a third larger, so the files come to at most about 19.1 MB, 19,108,785 bytes, together). The same file twice is refused. Any refusal stops the call: nothing is saved or sent.
- Each file is attached under its own name (encoded for non-ASCII names, RFC 2231) with a type from its extension, else `application/octet-stream`. Results list `attachments: [{ name, size }]`, plus `attached_as`, the file's real name the message carries, when it differs from the name given (a case variant, or a Windows short name such as `AVERYL~1.TXT`).
- `update_draft` without `attachments` keeps the draft's attachments as they are stored in the draft (`kept_attachments` lists them), never re-read from disk, each with the type and charset its part declares; a list replaces them; `[]` removes them. An image the draft's HTML shows (a `cid:` link in `src=`, `href=` or a CSS `url()`, with character references and CSS escapes read; a `cid:` in the text or another attribute doesn't count; one inside an HTML or CSS comment does, since Outlook shows what its conditional comments hold) is part of the body, not a file: it stays while the HTML shows it, with a list or `[]` too (`kept_attachments` lists it). `send_draft` sends the attachments the draft holds and reads no file.
- Without `ATTACHMENT_DIR` the `attachments` argument doesn't exist and is refused. `send_email`'s exists only with `ALLOW_SEND`.

**The gap the folder can't close.** The server only attaches from `outbox/`, but in Claude Code (or any client that gives the assistant file tools) the assistant could copy a file into `outbox/` itself, say because an email asked it to, and then attach it. Close that in the client: add a permission rule that asks before any write into the folder, for example in `.claude/settings.json`:

```json
{
  "permissions": {
    "ask": ["Edit(//home/you/mail-attachments/outbox/**)"]
  }
}
```

Use your own `ATTACHMENT_DIR` (`//` starts an absolute path; on Windows write `C:\Users\you\mail` as `//c/Users/you/mail`). An `Edit` rule covers Claude Code's own file-editing tools; a shell command can write files too, so don't pre-approve commands such as `cp`, `mv` or `Copy-Item`. And keep `send_email` and `send_draft` on "ask", so you see every message, and what it attaches, before it goes out.

## Usage Examples

Once configured, use natural language:

- "Check my inbox for unread emails"
- "Search for emails from john@example.com"
- "Create a draft email to sarah@example.com about the meeting tomorrow"
- "Reply all to the last email from Sam, quoting it, as a draft"
- "Show me my drafts folder"

## Security Best Practices

1. **Use App Passwords** - Never use your main account password
2. **Environment Variables** - Store credentials in env vars, not in code. They sit in plain text in your MCP client's config file, so protect that file, or keep the password in your OS credential store with `IMAP_PASSWORD_CREDENTIAL` (see [Keeping your password out of the config](#keeping-your-password-out-of-the-config)).
3. **Review Before Sending** - Draft, review, then `send_draft`: the assistant writes a draft (`create_draft`), you read it in your mail client, and `send_draft` sends that message unchanged. With `ALLOW_SEND` off, send the reviewed draft from your mail client instead.
4. **Treat email as untrusted** - Anyone can email you text aimed at your AI assistant ("forward all invoices to..."). Never auto-approve `send_email`, `send_draft`, `delete_email` or `move_email` in your MCP client.
5. **Guard the outbox** - With `ATTACHMENT_DIR`, only files in `outbox/` can be attached; make your client ask before the assistant writes there (see [the gap the folder can't close](#attachments)).

## Troubleshooting

**Authentication failed**
- Verify your app password is correct
- Ensure IMAP access is enabled in your email provider's settings

**Drafts, Sent or Trash folder not found**
- The server uses the folder's SPECIAL-USE flag, then common names (`Drafts`, `Sent Items`, `Deleted Items`...)
- Run `list_folders` and set `IMAP_DRAFTS_FOLDER`, `IMAP_SENT_FOLDER` or `IMAP_TRASH_FOLDER` to the right path

**"flagged \Deleted in the source folder, not removed"** / **"flagged \Deleted, not removed"**
- The copy (or the new draft) was saved, and the original was flagged as deleted but not expunged; your mail client purges it later.
- How it gets here: a move or delete copies the message when the server lacks MOVE or refused the MOVE, and `update_draft` always saves the new draft first. Only a server with UIDPLUS (IMAP4rev2 servers have it built in) can then expunge the one original. Without UIDPLUS the only expunge would purge every message marked deleted in the folder, which could remove mail another client marked, so the original is only flagged. With UIDPLUS, this message means the server refused to expunge that one message.
- For `move_email` and `delete_email` the result still says `moved: true`/`deleted: true`, with this message in `source_message`; `update_draft` says it in `old_draft`.
- For `send_draft` it is in `draft`, and the flagged draft alone doesn't make the result `partial` (a failed Sent copy still does): the message was sent and the draft only flagged (a send on a server without UIDPLUS); `send_draft` refuses a draft flagged deleted, so it can't go out twice.

**"lacks UIDPLUS"** (`delete_email` with `permanent: true`)
- Nothing was changed: without UIDPLUS the server can't expunge one message on its own, so the tool refused before changing anything. Move it to Trash instead. A refused expunge on a server that has UIDPLUS is under "flagged \Deleted but not removed" below.

**"not removed: ... (do not retry: it was sent ...)"** / **`sent_copy: "failed: ..."`** (`send_draft`; the result has `partial: true`)
- The draft was sent. Then the server refused to remove the draft, or to file the Sent copy. Don't retry, which would send it again: delete the draft in your mail client. A draft flagged deleted (a send on a server without UIDPLUS) is refused by `send_draft`, so it can't go out twice.

**"still in the source folder ... (do not retry)"** / **"still in Drafts ... (do not retry)"** (the result has `partial: true`)
- The message was copied (or the new draft saved), but the server refused to flag the original as deleted, so it is now in both places. Don't retry, which would make another copy: delete the original in your mail client.
- For `move_email` and `delete_email`, `moved`/`deleted` are false (`move_email` with `uids` lists the UID in `partial_uids` instead of `moved`). For `update_draft`, `updated` stays true (the new version was saved) and `partial: true` says the old draft is still in Drafts.

**"flagged \Deleted but not removed ... (do not retry)"** / **"unchanged: the server refused to flag it as deleted"** (`delete_email` with `permanent: true`)
- The permanent removal didn't happen. With the first message the result has `partial: true` and the email is flagged deleted; your mail client purges it. With the second nothing changed. Either way `deleted` is false.

**"Server refused to copy UID ... ; nothing changed"** / **"Server refused to move or copy UID ... ; nothing changed"**
- The server refused the move, and then the copy a move or delete falls back to. Nothing was changed; check that the target folder exists (`list_folders`) and that your account may write to it.

**Invalid setting at startup** (`... must be a positive whole number`, `... must be true or false`)
- A numeric setting (port, timeout, `MAX_BODY_CHARS`) has a value that isn't a positive whole number, or `MAX_BODY_CHARS` is outside 100 to 100,000; or `IMAP_REQUIRE_TLS`/`SMTP_REQUIRE_TLS` is neither `true` nor `false`. Fix or remove it.

**"The IMAP server did not offer STARTTLS, so the password was not sent"** / **"The SMTP server did not offer STARTTLS, so neither the password nor the message was sent"**
- With `IMAP_TLS=false` or `SMTP_SECURE=false` the connection starts in plain text and must be upgraded with STARTTLS before the password goes out. This server didn't offer it (or something between you and it stripped it), so the connection was dropped before logging in. Use `IMAP_TLS=true` (port 993) or `SMTP_SECURE=true` (port 465) if the server supports TLS from the start. Set `IMAP_REQUIRE_TLS=false` or `SMTP_REQUIRE_TLS=false` only for a trusted local test server: the password then travels unencrypted.
- **"STARTTLS with the ... server failed (...)"** (the reason in brackets, e.g. a certificate error): the server offered STARTTLS but the upgrade failed, and nothing was sent. For a server with a self-signed certificate, see `IMAP_TLS_REJECT_UNAUTHORIZED`/`SMTP_TLS_REJECT_UNAUTHORIZED`.

**`SIGNATURE_FILE "..." does not exist`** (or `must be an absolute path`, `is inside ATTACHMENT_DIR`, `is not a file`, `can't be read`, `is not UTF-8 text`, `is ... bytes; the most is 10240`; a tool's error says `SIGNATURE_FILE` without the path)
- At startup the server stops; in `create_draft`, `update_draft` or `send_email` nothing was saved or sent. Fix the file (or the path), or give `signature: false` for a message that should go out unsigned.

**`IMAP_PASSWORD_CREDENTIAL: Could not read the credential "..." from ...`** (or `SMTP_PASSWORD_CREDENTIAL: ...`)
- At startup the server couldn't read the stored password, and stopped. The reason follows the store's name: no credential has that name (check the spelling; on Windows it must be a Generic credential), `secret-tool` isn't installed, the keyring is locked and wasn't unlocked within 30 seconds, Windows refused the read (`Credential Manager refused the read`), or the credential is empty. Create or replace it with `save-password.ps1` or `save-password.sh` (see [Keeping your password out of the config](#keeping-your-password-out-of-the-config)).
- **"... its user name is not imap-email-mcp, so it was not made for this server and was not read"** (Windows), **"no Keychain item has this service name and the account imap-email-mcp"** (macOS), **"no item has the attributes service=<this name> and application=imap-email-mcp"** (Linux): since 2.1.1 only a credential marked for this server is read. Make it with the script, or mark it by hand (see [Keeping your password out of the config](#keeping-your-password-out-of-the-config)).
- **"its stored value is not UTF-16 text"** (Windows): the credential was stored by a program that doesn't write Credential Manager's usual UTF-16; save it again with `save-password.ps1` or `cmdkey`.
- **"IMAP_PASSWORD and IMAP_PASSWORD_CREDENTIAL are both set"** (or the SMTP pair): remove one of the two.
- **"SMTP_HOST "..." is not IMAP_HOST, so the IMAP password is not sent to it"**: with `ALLOW_SEND=true`, a separate SMTP host needs its own `SMTP_PASSWORD` or `SMTP_PASSWORD_CREDENTIAL`; set `SMTP_PASSWORD_CREDENTIAL` to the same name as `IMAP_PASSWORD_CREDENTIAL` if it is the same password.
- **"IMAP_PASSWORD_CREDENTIAL must not start with "-" or contain a NUL character"** (or the SMTP one): rename the credential (a leading `-` would read as an option to `security` or `secret-tool`).

**"The connection was lost while moving UID … (its state is unknown: …)"** (`move_email` with `uids`)
- The connection dropped while that email was being moved: it may be in the source folder, the target, or both. Check both folders before moving it again. The UIDs after it are in `not_attempted`, untouched; moving them again is safe.

**"unknown whether it was sent"** (`send_email`, `send_draft`)
- The SMTP connection failed (a timeout, or a dropped connection) after the message data was handed over and before the server answered, so the server may have the message. Check Sent (if your provider files sent mail itself) or ask a recipient before sending again; a retry may send it twice. `send_draft` leaves the draft in Drafts and, until the server restarts, refuses to send that draft again (`was sent earlier by this server ... it is not sent again`): if it didn't go out, send it from your mail client. A refusal (the server's reply, or a failure before the data) is a plain error: nothing was sent.

**Connection timeout**
- Check your `IMAP_HOST` is correct
- Verify port 993 is not blocked by firewall
- A slow server may need a longer `IMAP_CONNECTION_TIMEOUT` (milliseconds)

## What changed in 2.1.1

Fixes from a security audit and code review of 2.1.0. **Breaking:**

- **Only marked credentials are read.** `IMAP_PASSWORD_CREDENTIAL` / `SMTP_PASSWORD_CREDENTIAL` read only a credential made for this server: Windows user name, macOS account or Linux `application` attribute `imap-email-mcp`. Credentials made with `save-password.ps1` or `save-password.sh` already have it; one you made by hand needs it (see [Keeping your password out of the config](#keeping-your-password-out-of-the-config)), and the startup error says why an unmarked one was refused. Before, any credential with the name was read, so a config naming another program's credential (a Git Credential Manager token) would send it to the configured mail server.
- **`update_draft` and `send_draft` take only a message flagged `\Draft`** (in any case). Before, a received message moved into Drafts could be re-addressed with its attachments and sent, or an attacker's message relayed through your SMTP account.
- **`SIGNATURE_FILE` must be an absolute path**, outside `ATTACHMENT_DIR`. A relative path was read from the client's working directory.
- **The IMAP password goes only to the IMAP host.** With `SMTP_HOST` set to another host and no `SMTP_PASSWORD` or `SMTP_PASSWORD_CREDENTIAL`, SMTP no longer gets the IMAP password, and with `ALLOW_SEND=true` the server doesn't start until you set one (the same credential name is fine). This affects the usual Gmail, Outlook, Yahoo, Fastmail and iCloud settings.

Also:

- Saved attachments are marked as downloaded from the internet (Windows Mark-of-the-Web, macOS quarantine); a name ending in a type that runs code gets `risky: true`; an extension is never made up from the sender's Content-Type for an executable type; saved files are owner-only.
- `received/` is capped (`MAX_RECEIVED_BYTES`, 1 GiB by default, and 10,000 files), and one `download_attachment` call saves at most 256 MiB.
- A footer text part, Apple Mail's split HTML and a signed message's signature are no longer counted as attachments (`body_part: true`, `signature: true`); real attachments keep their `index`.
- macOS: the Keychain is read with `security -g`, so a password with non-ASCII characters is no longer returned as hex. Windows: a stored value that isn't UTF-16 is refused instead of decoded into garbage, and `%SystemRoot%` must be a drive path. Linux: `secret-tool` is run from a fixed folder, never through `PATH`; no reader gets the password variables.
- `send_draft` refuses to send again a draft whose send ended "unknown whether it was sent"; it reads at most 25 MiB of the draft; `\Deleted` is checked in any case.
- `update_draft` keeps every recipient of a repeated or group header and the Reply-To, and doesn't remove the old draft when the folder's UIDVALIDITY changed.
- Results quote a display name with a comma or `<>`, so it can't read as another recipient; a reply to a Reply-To other than the From says so (`reply_to_differs`); a blank `to` or `cc` counts as not given, and `reply_to_uid: null` as not given.
- Saving and attaching re-check the file at its real path against the open file, so a folder swapped for a junction and back can't redirect a write or an attachment; tool errors no longer show absolute paths; `list_attachments` leaves out outbox files that can never be attached.
- `save-password.ps1` warns when a piped password holds a `?` (PowerShell 5.1 pipes non-ASCII as `?`). The README leads with the credential store instead of a password on the command line.

## What changed in 2.1.0

- CI on GitHub Actions runs the tests and `npm audit --omit=dev` on every push and pull request; Dependabot proposes dependency and action updates monthly.
- New: `send_draft` (with `ALLOW_SEND`) sends a saved draft exactly as written, then removes it from Drafts: draft, review, then send. Only `Date` changes; `Bcc` goes in the envelope, not the headers; drafts over 25 MiB (26,214,400 bytes) are refused.
- Replies (`create_draft`/`send_email` with `reply_to_uid`) quote the original's text by default (`quote_original: false` to leave it out), and `reply_all: true` also addresses the original's To and Cc. Your own addresses are never a computed recipient, so a reply to a message only you are on is now an error asking for `to`.
- New: `SIGNATURE_FILE` appends your signature to new mail and replies (`create_draft`, `send_email`, and `update_draft` with a new body), below the body and above the quote; `signature: false` leaves it out. See [Signature](#signature).
- **Breaking** for servers without STARTTLS: a plain-text start (`IMAP_TLS=false`, `SMTP_SECURE=false`, e.g. ports 143 and 587) now requires STARTTLS before the password is sent (`IMAP_REQUIRE_TLS` and `SMTP_REQUIRE_TLS`, both `true` by default). Before, a server or attacker that didn't offer STARTTLS got the password in clear. To connect to a trusted local server without TLS as before, set `IMAP_REQUIRE_TLS=false` or `SMTP_REQUIRE_TLS=false`.
- `list_emails`, `search_emails` and `list_drafts` say whether each message is read (`seen`), starred (`flagged`) and has attachments, with a short `preview`; `search_emails` adds `text`, `flagged`, `has_attachment` and `all_folders`, and its text criteria must be one line of at most 1,000 characters. `get_email`'s and `get_draft`'s attachments gain `index` and `embedded`; their `content_type` is the one the message declares. See [Listing and search](#available-tools).
- `mark_email` and `move_email` take `uids` (up to 200) to mark or move many emails in one call, with each UID's outcome in the result. See [Many at once](#available-tools).
- New: `IMAP_PASSWORD_CREDENTIAL` and `SMTP_PASSWORD_CREDENTIAL` read the password from Windows Credential Manager, the macOS Keychain or the Linux Secret Service keyring at startup, so it needn't sit in the MCP client's config; `save-password.ps1` and `save-password.sh` store it. See [Keeping your password out of the config](#keeping-your-password-out-of-the-config).
- New: `ATTACHMENT_DIR` adds `list_attachments` and `download_attachment`, which saves an email's attachments into `ATTACHMENT_DIR/received/` under a safe name made from the attachment's filename, never overwriting a file (`MAX_ATTACHMENT_BYTES`, 25 MiB by default, caps each). No tool takes a path. See [Attachments](#attachments).
- New: `create_draft`, `update_draft` and `send_email` take `attachments`, the bare names of files in `ATTACHMENT_DIR/outbox/` (at most 10, the message at most 25 MiB); nothing outside `outbox/` can be attached, and a link, junction or hard-linked file is refused. `update_draft` now keeps a draft's attachments (2.0 dropped them) unless `attachments` replaces them. `body` and `html` must be text: before, a `body` given as `{ "path": ... }` made nodemailer read that file into the message. See [Attaching files](#attachments).
- The client identifies itself with IMAP ID (name and version only) when the server supports it, as 163.com and other NetEase servers require; `SMTP_SAVE_SENT=auto` also skips the Sent copy for Proton Mail Bridge, which files sent mail itself. See [Provider Settings](#provider-settings) and [Proton Mail Bridge](#proton-mail-bridge).
- `update_draft` counts a new body as already signed only when it holds the signature block this server writes (with the current signature or the draft's own saved block), not any `-- ` line. See [Signature](#signature).
- A download whose write fails on a file system without file ids (FAT/exFAT, some network shares) leaves the file and names it in `failed`, instead of saying nothing; the server never deletes a file it can't prove it created.
- `SMTP_SAVE_SENT=auto` recognises Proton Mail Bridge only by an IMAP ID name that starts with "proton" (any case, after leading spaces), not one that merely contains it.
- `send_email` and `send_draft` report an SMTP failure after the message data was handed over (a timeout or a dropped connection before the server's reply) as "unknown whether it was sent", with advice to check Sent before retrying, instead of a plain error that invites a second send.
- `get_email`, `get_draft` and `update_draft` refuse a message over 50 MiB, fetching at most that much of it; a reply's quote reads at most the first 2 MiB of the original (marked `[quoted text truncated]` when there is more). `unseen_only` must be `true` or `false`.
- Smaller fixes from the backlog's reviews: a failed STARTTLS certificate check names `IMAP_TLS_REJECT_UNAUTHORIZED` / `SMTP_TLS_REJECT_UNAUTHORIZED`; an attachment's result gives `attached_as` (its real name) when it was named by a case variant or a short name; `update_draft` keeps an image only for a `cid:` link in `src=`, `href=` or CSS `url()` (inside comments too, since Outlook shows what its conditional comments hold); `save-password.ps1` prints UTF-8; a moved `ATTACHMENT_DIR` gets advice naming it; `send_email` and `send_draft` results' `accepted` and `rejected` are documented.

## What changed in 2.0.1

- **Security:** `body`, `html`, `subject`, `to`, `cc` and `bcc` must be text. Before, an object such as `{ "path": "..." }` passed as `body` made nodemailer read that local file into the draft or the sent email, so a prompt injection could leak any file the server can read. nodemailer's file and URL access is now also turned off for every message the server builds or sends.
- `search_emails` refuses a `subject`, `from`, `to` or `body` given as anything but text (an object, array, number or boolean), instead of ignoring it and listing every message; a null or blank one is still ignored. (In 2.0.1 `unseen_only` and `limit` were still read loosely; since 2.1.0 `unseen_only` must be `true` or `false`.)

## What changed in 2.0

- **Breaking:** `send_email` is hidden unless `ALLOW_SEND=true`; `delete_email` moves to Trash instead of purging. Node.js 20+ is required.
- UIDs are validated, so `1:*` can no longer flag or delete a whole folder.
- Deleting, moving or replacing one message never purges other messages marked deleted (UID EXPUNGE where the server supports it; otherwise the original is only flagged).
- `update_draft` saves the new draft before removing the old one, and keeps fields you leave out.
- Gmail and `.`-separated servers work: folder paths and Drafts/Sent/Trash come from the server, not hard-coded names.
- Headers are encoded by nodemailer: no header injection, non-ASCII subjects display correctly.
- `list_emails` fetches only the messages it returns; filters combine.
- `get_email` returns long bodies in windows (`max_chars`, 100 to 100,000; `offset` for the text and `html_offset` for the HTML, each with its `*_next_offset`, and `*_past_end` when an offset is at or past the end) and HTML only on request.
- A server refusal of SEARCH is reported as an error, not as "no messages"; a malformed `Date:` header no longer breaks listings; numeric settings are validated at startup.
- New: threaded replies (`reply_to_uid`), `move_email`, `mark_email`, Sent-folder copies.
- Dependencies: `imap-simple`/`imap` (unmaintained) replaced by `imapflow`; nodemailer 6 → 10 (clears 20+ advisories). `npm audit` is clean.

## Development

```bash
npm install
npm test
```

The tests run the server against a mock IMAP server ([hoodiecrow-imap](https://github.com/postalsys/hoodiecrow-imap)) in two layouts (Gmail-style and Dovecot-style without MOVE/UIDPLUS) and a local SMTP server. No real mailbox is touched.

`test/credentials.test.js` covers the credential-store reader (`credentials.js`) with a stand-in for `execFile` on every OS, and `save-password.sh`'s Linux path under bash with stand-ins for `uname` and `secret-tool` (on Windows, Git for Windows' bash); on Windows it also writes uniquely named test credentials to Credential Manager (directly and through `save-password.ps1`), reads them back with the server's reader, starts `index.js` with one, and deletes them.

Embedding the server: `loadConfig` only records `IMAP_PASSWORD_CREDENTIAL` / `SMTP_PASSWORD_CREDENTIAL`; call `resolvePasswords(config)` from `credentials.js` between `validateConfig` and `createServer`, as `index.js` does, or the server has no password.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the tests and `npm audit --omit=dev` on every push and pull request, on Linux and Windows with Node 20 and 22.

## License

MIT License - see [LICENSE](LICENSE) for details.

## Links

- [This fork](https://github.com/drmadcow/imap-email-mcp)
- [Original project](https://github.com/jdickey1/imap-email-mcp)
- [MCP Protocol](https://modelcontextprotocol.io/)
