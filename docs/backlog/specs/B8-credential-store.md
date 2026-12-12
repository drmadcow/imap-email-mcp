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

## Step 0 (the spec against the code, 2026-12-11)

- `loadConfig` is synchronous and the read is not, so the read is a separate step: `loadConfig` records the names
  (`imap.passCredential`, `smtp.passCredential`), `validateConfig` reports the startup problems, and `index.js`
  then calls `resolvePasswords(config)` (new module `credentials.js`) once, stopping with the error on a failed
  read. Tests that build configs with `IMAP_PASSWORD` are unaffected.
- SMTP order: `SMTP_PASSWORD`, else `SMTP_PASSWORD_CREDENTIAL`, else the IMAP password (literal or from its
  credential). The same name for both is read once. A missing password reads `IMAP_PASSWORD (or
  IMAP_PASSWORD_CREDENTIAL)`; an SMTP credential alone does not stand in for the IMAP password.
- Names are trimmed and blank is unset, as for `SIGNATURE_FILE`. A name starting with `-` (it could read as an
  option to `security` or `secret-tool`) or holding a NUL is a startup problem; every other character is allowed.
- The errors never repeat the command's stdout or stderr (either could hold the value); they give the reason from
  the exit code (Windows script exit 2 = not found, `security` 44 = not found, `secret-tool` 1 = not found or
  unreadable), ENOENT, a timeout, or an empty value.
- The Windows child gets the server's environment minus `IMAP_PASSWORD`/`SMTP_PASSWORD`, plus
  `IMAP_EMAIL_MCP_CREDENTIAL_NAME`. The script writes the password as UTF-8 bytes to stdout (the console code page
  would garble non-ASCII); the blob is read as UTF-16LE, as Credential Manager stores it.
- `npm test` ran only `test/server.test.js`; it now also runs `test/credentials.test.js`. `package.json`'s
  `files` gains `credentials.js` and the two scripts (in the repo root, as the spec names them).
- Setup scripts: with standard input redirected they read the password as one line from it (scripting, and how they
  were tried here), still never an argument. `save-password.ps1` replaces or removes only a credential it created
  (its comment marks it), so a name already used by another program is refused. On macOS `security
  add-generic-password ... -w` prompts itself (no stdin mode there). aylacullen's scripts were not used; nothing is
  adapted, so the README credits no one.

## Review

### B8 review (PR #9), step 2

| Finding | Outcome |
|---|---|
| F1 a stored trailing newline is dropped on Windows | Fixed, and wider than reported: libsecret's `secret-tool` (tool/secret-tool.c, `write_password_stdout`) adds its newline only when stdout is a terminal, so Linux lost the character too. The one-newline trim now applies only to macOS (`security -w` always adds one); Windows and Linux output is the value as stored. Tests: per-platform trim (fakes), the Windows round-trip value ends with `\n` and reads whole. pi's suggested fix (a newline from the Windows script) would have left Linux wrong. |
| F2 `save-password.sh` doesn't refuse a name another program uses; `--remove` aborts silently | Fixed in the script (the reader's commands stay as specified): before saving or removing, an item under the name that isn't the script's own (account / `application` `imap-email-mcp`) is refused and left alone; `--remove` of a missing item says "nothing removed" (`secret-tool clear` exits 1 when nothing matched, which `set -e` turned into a silent stop). pi's "both tools print every match" is wrong (each prints the first), but the wrong-item read stands. Tests: `save-password.sh` under bash with stand-ins for `uname` and `secret-tool`. Limit: an item another program adds under the name after the script saved one is not detected (secret-tool cannot list attributes without printing secrets). |
| C1 `index.js`'s success path untested | Fixed: the round-trip starts `index.js` with the test credential, expects "running on stdio" and exit 0 on stdin close, and no value in its output. |
| C2 `save-password.sh` untested | Fixed: the three `save-password.sh` tests above (stdin, never an argument, read-back, refusal, `--remove`). They run on every OS with bash (Git for Windows' `usr\bin\bash.exe` on Windows), skipped only where none exists. |
| C3 macOS/Linux exit codes pinned by fakes only | By design: the spec allows only the Windows round-trip. libsecret's source confirms lookup's exit 1 for not-found and errors alike. |
| C4 README omits the NUL rule and the bad-name problem | Fixed in the README (name rule, troubleshooting entry). A NUL can't reach `loadConfig` from a real environment; the check guards hand-built configs. |
| C5 the printed env line is unquoted | Fixed: both scripts print `"IMAP_PASSWORD_CREDENTIAL": <name as a JSON string>`; README step 2 says to quote such a name in a shell command. Tests: the printed line parses as JSON holding an awkward name (`.sh` and, on Windows, `.ps1` saving from stdin, read by the server's reader, then `--remove`). |
| C6 Windows read errors other than not-found are "exit 1" | Fixed: the script exits 3 when `CredReadW` fails otherwise ("Credential Manager refused the read (exit 3)"); `Add-Type` stays outside the catch, so a compile failure is still exit 1. Tests: the reason, and the script's shape. |
| C7 embeddings must call `resolvePasswords` | Fixed: one line in the README's Development section. |
| (own) `save-password.sh` ships in `files`; a Windows checkout (autocrlf) would pack it with CRLF | `.gitattributes`: `*.sh text eol=lf`. |

### B8 review (PR #9), step 2 after fix check 1

| Finding | Outcome |
|---|---|
| N1 `save-password.sh`'s JSON line leaves control characters other than tab, CR and LF raw (not JSON) | Defect, fixed: `json_string` escapes backslash, quote and every character 0x01-0x1F as `\u00XX`, with quoted (literal) replacements. Test: a name with 0x01, 0x0B, 0x0C, 0x1F, tab, newline, a quote and a backslash prints a line that parses back to the name (fails against d566a76: "Bad control character"). |
| N2, N3, test text lock | Nits: recorded below. |

#### Leftover nits (fix check 1)

- N2 `save-password.ps1:183-185`: the JSON line is written in the console code page; on screen a non-ASCII name is right, but through a pipe it doesn't round-trip (write it as UTF-8 bytes, as `credentials.js`'s script does).
- N3a `save-password.sh:76`: the macOS half of the foreign-name guard (`security find-generic-password -s`, `-a`) has no test (a `Darwin` stand-in and a stand-in `security` would pin the script's logic).
- N3b `README.md:165`: "refuse a name another program's credential already uses" omits the limit that an item another program adds after the script saved one is not detected (recorded in step 2's F2 row).
- `test/credentials.test.js:87-88`: the exit-3 check locks the Windows script's text (the behaviour is pinned by the failures table too); say so in a comment or drop the `indexOf` pair.

#### Leftover nits (fix check 2)

- N-A `README.md:157`: step 2's `IMAP_PASSWORD_CREDENTIAL=imap-email-mcp` form can't carry the names the scripts now escape; point at the printed JSON line.
- N-B `test/credentials.test.js` (`save-password.ps1` test): its name has no control characters, so the `.ps1`'s JSON escaping (`ConvertTo-Json`) is untested for them.
- N-C (no change): the new `.sh` constructs (`for ((…))`, `printf -v`, quoted patterns) are all in bash 3.0+, so macOS's `/bin/bash` 3.2 is fine.
