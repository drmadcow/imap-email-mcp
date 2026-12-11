# B8 — Password from the OS credential store

## Goal

The mail password need not sit in plain text in the MCP client's config file: it can come from Windows Credential
Manager, the macOS Keychain or the Linux Secret Service keyring.

## Configuration

- `IMAP_PASSWORD_CREDENTIAL`: the name of a stored credential, used when `IMAP_PASSWORD` is not set.
- `SMTP_PASSWORD_CREDENTIAL`: the same for SMTP; falls back to the IMAP password as today.
- Both a password and a credential name set → startup problem (ambiguous).

## Reading

- **No new native dependency.** Fixed commands through `execFile` (never a shell, arguments as an array):
  - Windows: `powershell.exe` (absolute path under `%SystemRoot%`) `-NoProfile -NonInteractive -EncodedCommand`,
    with a script that calls `CredReadW` through `Add-Type` (Generic credential, target = the name) and writes the
    password to stdout. The name is passed as an environment variable of the child, never interpolated into the
    script.
  - macOS: `/usr/bin/security find-generic-password -s <name> -w`.
  - Linux: `secret-tool lookup service <name>` (the error says to install libsecret-tools if missing).
- Read **once at startup**; the password is held only in memory. Timeout 30 s.
- The password never appears in a log, an error message, a tool result, or the process's arguments. Errors say which
  credential name failed and how to create it, never the value.

## Setup scripts

- `save-password.ps1` (Windows) and `save-password.sh` (macOS/Linux): prompt for the password without echo (never a
  command-line argument), store it under the given name, confirm it can be read back without printing it, and print
  the env line to use. `--remove` deletes it.
- Written for this repo. aylacullen's MIT scripts may be read for reference; anything adapted is credited in the
  README.

## Tests

- The reader is a module with an injectable `execFile`. On every OS, tests cover: the right command and arguments per
  platform; the name passed by environment on Windows (a name containing `'`, `"`, `;`, `$(…)` and a newline reaches
  the child unchanged and never appears in the script text); stdout trimmed of exactly one trailing newline; a
  non-zero exit or timeout → an error without the password; ambiguity and missing-name startup problems.
- A real round-trip on Windows (write a test credential with `CredWriteW` through PowerShell, read it with the server's
  reader, delete it) runs only on Windows (the one platform-specific test allowed in this backlog). CI runs it on
  `windows-latest`.

## Docs

README "Keeping your password out of the config" with the scripts; `.env.example`.

## Review
