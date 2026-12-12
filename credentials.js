/**
 * IMAP Email MCP Server: the mail password from the OS credential store (B8).
 *
 * IMAP_PASSWORD_CREDENTIAL / SMTP_PASSWORD_CREDENTIAL name a stored credential; index.js reads it once at startup
 * and the password is held only in memory. Each platform's fixed command runs through execFile (never a shell, the
 * arguments as an array), with no native dependency:
 * - Windows: powershell.exe under %SystemRoot% (a drive path), -EncodedCommand with a script that calls CredReadW (a
 *   Generic credential). The name reaches the script as an environment variable of the child, never in the script
 *   text. Only a credential whose user name is imap-email-mcp is read; its value must be UTF-16 text.
 * - macOS: /usr/bin/security find-generic-password -s <name> -a imap-email-mcp -g (the password line on stderr; -w
 *   would print a password with any byte outside printable ASCII as bare hex, which can't be told from a password
 *   that is itself hex)
 * - Linux (and other Unix): secret-tool lookup service <name> application imap-email-mcp (libsecret), from a fixed
 *   folder, never found through PATH
 * Only an item marked as made for this server is read (2.1.1, CR1): the account, attribute or user name
 * imap-email-mcp, which save-password.ps1 and save-password.sh set. An item another program made under the same name
 * (a Git Credential Manager token, say) is never read, so it can never be sent to a mail server as the password. The
 * child never gets IMAP_PASSWORD or SMTP_PASSWORD.
 * The password never appears in a log, an error, a tool result or a command line: errors name the credential and how
 * to create it, never the value, and never repeat the command's output.
 *
 * @license MIT
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 as winPath } from 'node:path';

/** How long one read may take: 30 s (a keyring may be waiting to be unlocked). */
export const CREDENTIAL_TIMEOUT_MS = 30000;
/** The environment variable that carries the credential's name to the Windows script. */
export const WINDOWS_NAME_VAR = 'IMAP_EMAIL_MCP_CREDENTIAL_NAME';
/** The Windows script's exit code when no Generic credential has the name. */
const WINDOWS_NOT_FOUND_EXIT = 2;
/** The Windows script's exit code when CredReadW fails for another reason (the Windows error is not shown). */
const WINDOWS_READ_FAILED_EXIT = 3;
/** The Windows script's exit code when a Generic credential has the name but its user name is not MARKER. */
const WINDOWS_UNMARKED_EXIT = 4;
/** The Windows script's exit code when the stored value is not UTF-16 text (odd length, or a lone surrogate). */
const WINDOWS_NOT_UTF16_EXIT = 5;
/** security's exit code for errSecItemNotFound. */
const MACOS_NOT_FOUND_EXIT = 44;
/**
 * The mark of a credential made for this server: the Windows user name, the macOS account and the Secret Service
 * attribute application. save-password.ps1 and save-password.sh set it.
 */
export const MARKER = 'imap-email-mcp';
/** Where secret-tool is looked for, in order (Debian/Ubuntu/Fedora/Arch, a local build, NixOS); never through PATH. */
export const SECRET_TOOL_PATHS = ['/usr/bin/secret-tool', '/usr/local/bin/secret-tool', '/run/current-system/sw/bin/secret-tool'];

const HOW_TO_CREATE = 'Create it with save-password.ps1 (Windows) or save-password.sh (macOS, Linux), or by hand with the mark imap-email-mcp; see the README, "Keeping your password out of the config"';

/**
 * The Windows reader. It reads the name from $env:IMAP_EMAIL_MCP_CREDENTIAL_NAME, so no value is ever part of the
 * script, and writes the password to stdout as UTF-8 bytes with no newline (the console's code page would garble
 * non-ASCII). Exit 2: no Generic credential has that name; exit 3: CredReadW failed otherwise; exit 4: the credential's
 * user name is not imap-email-mcp (not made for this server: its value is never read); exit 5: the value is not
 * UTF-16 text (an odd number of bytes or a lone surrogate, e.g. a UTF-8 blob another program stored).
 */
export const WINDOWS_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ImapEmailMcpCredRead {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr buffer);
  public static byte[] Read(string target, string marker, out int status) {
    status = 0;
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) { status = ${WINDOWS_NOT_FOUND_EXIT}; return null; }
      throw new Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string user = c.UserName == IntPtr.Zero ? null : Marshal.PtrToStringUni(c.UserName);
      if (!String.Equals(user, marker, StringComparison.Ordinal)) { status = ${WINDOWS_UNMARKED_EXIT}; return null; }
      byte[] blob = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, blob, 0, c.CredentialBlobSize);
      try {
        if (blob.Length % 2 != 0) { status = ${WINDOWS_NOT_UTF16_EXIT}; return null; }
        string text;
        try { text = new System.Text.UnicodeEncoding(false, false, true).GetString(blob); }
        catch (ArgumentException) { status = ${WINDOWS_NOT_UTF16_EXIT}; return null; }
        return new System.Text.UTF8Encoding(false, true).GetBytes(text);
      } finally {
        Array.Clear(blob, 0, blob.Length);
      }
    } finally {
      CredFree(p);
    }
  }
}
'@
$status = 0
try { $bytes = [ImapEmailMcpCredRead]::Read($env:${WINDOWS_NAME_VAR}, '${MARKER}', [ref]$status) } catch { exit ${WINDOWS_READ_FAILED_EXIT} }
if ($status -ne 0) { exit $status }
if ($null -eq $bytes) { exit ${WINDOWS_READ_FAILED_EXIT} }
$out = [Console]::OpenStandardOutput()
$out.Write($bytes, 0, $bytes.Length)
$out.Flush()
exit 0
`;

/** -EncodedCommand takes the script as base64 of its UTF-16LE text. */
export function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** An environment variable's value, looked up without regard to case (Windows names are case-insensitive). */
function envGet(env, name) {
  const key = Object.keys(env || {}).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** Variables the child never gets: the passwords themselves, and any stale copy of the name variable. */
const CHILD_ENV_DROPPED = new Set(['IMAP_PASSWORD', 'SMTP_PASSWORD', WINDOWS_NAME_VAR]);

/** The store each platform reads, as the errors name it. */
export function storeName(platform = process.platform) {
  if (platform === 'win32') return 'Windows Credential Manager';
  if (platform === 'darwin') return 'the macOS Keychain';
  return 'the Secret Service keyring';
}

/** A drive path such as C:\Windows: never a UNC path (\\server\share) or a root-relative one (\Windows). */
const DRIVE_PATH = /^[A-Za-z]:\\/;

/** The environment for the child: the caller's, without CHILD_ENV_DROPPED (in any case). */
function childEnvironment(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (!CHILD_ENV_DROPPED.has(k.toUpperCase())) out[k] = v;
  }
  return out;
}

/**
 * The fixed command that reads the credential `name` on `platform`: { file, args, options }. execFile runs it with
 * no shell, and the child never gets a password variable. On Windows the name is only in options.env; elsewhere it is
 * one array argument. `exists` (for tests) says whether a secret-tool candidate is there; with none, the first is
 * named, so the run fails as not found.
 */
export function credentialCommand(name, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const base = { timeout: CREDENTIAL_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'buffer', env: childEnvironment(env) };
  if (platform === 'win32') {
    const root = envGet(env, 'SystemRoot');
    const systemRoot = typeof root === 'string' && DRIVE_PATH.test(root) ? root : 'C:\\Windows';
    base.env[WINDOWS_NAME_VAR] = name;
    return {
      file: winPath.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
      options: base,
    };
  }
  if (platform === 'darwin') {
    return { file: '/usr/bin/security', args: ['find-generic-password', '-s', name, '-a', MARKER, '-g'], options: base };
  }
  const file = SECRET_TOOL_PATHS.find((p) => exists(p)) || SECRET_TOOL_PATHS[0];
  return { file, args: ['lookup', 'service', name, 'application', MARKER], options: base };
}

/** The password line /usr/bin/security -g writes to stderr. */
const MACOS_PASSWORD_LINE = /^password: (.*)$/;

/**
 * The password from `security find-generic-password -g`'s stderr (its stdout holds only the item's attributes). Apple's
 * SecurityTool (keychain_find.c, do_password_item_printing; keychain_utilities.c, print_buffer) writes the line
 * "password: " and then: nothing for an empty value; "<bytes>" in quotes when every byte is printable ASCII other
 * than a backslash; otherwise 0x and every byte as two upper-case hex digits (then, when some bytes are printable,
 * two spaces and a quoted, escaped copy, ignored here). Unlike -w (which prints any such password as bare lower-case
 * hex, so a password that is itself hex can't be told apart), this is unambiguous. Returns the bytes as UTF-8 text,
 * or null when the output isn't in that form or the bytes aren't UTF-8. The output is never shown.
 */
export function parseMacPassword(stderr) {
  const lines = String(stderr).split(/\r?\n/);
  const line = lines.filter((l) => MACOS_PASSWORD_LINE.test(l)).at(-1);
  if (line === undefined) return null;
  const rest = MACOS_PASSWORD_LINE.exec(line)[1];
  let bytes;
  const hex = /^0x((?:[0-9A-F]{2})+)(?: {2}".*")?$/.exec(rest);
  if (hex) bytes = Buffer.from(hex[1], 'hex');
  else if (rest === '') return '';
  else if (/^"[\x20-\x5b\x5d-\x7e]*"$/.test(rest)) return rest.slice(1, -1);
  else return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Why a read failed, without the command's output (which could hold the password). */
function failureReason(err, platform) {
  if (err && err.code === 'ENOENT') {
    if (platform === 'win32') return 'powershell.exe was not found';
    if (platform === 'darwin') return '/usr/bin/security was not found';
    return `secret-tool was not found in ${SECRET_TOOL_PATHS.join(', ')}: install libsecret-tools (Debian, Ubuntu) or libsecret (Fedora, Arch)`;
  }
  if (err && (err.killed || err.signal)) return `it took longer than ${CREDENTIAL_TIMEOUT_MS / 1000} s (is the keyring locked?)`;
  if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'the stored value is too large';
  const exit = err && typeof err.code === 'number' ? err.code : null;
  const foreign = 'an item another program made under this name is never read, so it can never be sent to a mail server as your password';
  if (platform === 'win32' && exit === WINDOWS_NOT_FOUND_EXIT) return 'no Generic credential has this name';
  if (platform === 'win32' && exit === WINDOWS_READ_FAILED_EXIT) return 'Credential Manager refused the read (exit 3)';
  if (platform === 'win32' && exit === WINDOWS_UNMARKED_EXIT) {
    return `a Generic credential has this name, but its user name is not ${MARKER}, so it was not made for this server and was not read (${foreign})`;
  }
  if (platform === 'win32' && exit === WINDOWS_NOT_UTF16_EXIT) {
    return 'its stored value is not UTF-16 text (an odd number of bytes or a broken character; another program may have stored it as UTF-8), so it was not used';
  }
  if (platform === 'darwin' && exit === MACOS_NOT_FOUND_EXIT) {
    return `no Keychain item has this service name and the account ${MARKER} (${foreign})`;
  }
  if (platform !== 'win32' && platform !== 'darwin' && exit === 1) {
    return `no item has the attributes service=<this name> and application=${MARKER} (${foreign}), or the keyring could not be read (exit 1)`;
  }
  return exit !== null ? `the command failed (exit ${exit})` : 'the command failed';
}

/** A credential name as the errors show it: quoted, with any line break or quote escaped. */
function shown(name) {
  return JSON.stringify(name);
}

/**
 * The password stored under `name`, read with the platform's fixed command. `execFile` is injectable for tests
 * (Node's signature: file, args, options, callback(err, stdout, stderr)). Rejects with an Error that names the
 * credential and never holds the value or the command's output.
 */
export function readCredential(name, { platform = process.platform, env = process.env, execFile = nodeExecFile } = {}) {
  const { file, args, options } = credentialCommand(name, { platform, env });
  const store = storeName(platform);
  return new Promise((resolve, reject) => {
    const fail = (reason) => reject(new Error(`Could not read the credential ${shown(name)} from ${store}: ${reason}. ${HOW_TO_CREATE}.`));
    try {
      execFile(file, args, options, (err, stdout, stderr) => {
        if (err) return fail(failureReason(err, platform));
        const asText = (b) => (Buffer.isBuffer(b) ? b.toString('latin1') : String(b ?? ''));
        // macOS: the password line on stderr, as parseMacPassword reads it; elsewhere stdout is the value, as stored.
        const text = platform === 'darwin' ? parseMacPassword(asText(stderr)) : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
        if (text === null) return fail('the Keychain tool\'s output was not in the form expected, or the value is not UTF-8');
        if (text === '') return fail('it is empty');
        resolve(text);
      });
    } catch (err) {
      fail(failureReason(err, platform));
    }
  });
}

/**
 * Fills config.imap.pass and config.smtp.pass from the credentials loadConfig recorded (imap.passCredential,
 * smtp.passCredential), once. SMTP without its own password or credential uses the IMAP password, as with
 * IMAP_PASSWORD, only when it is the IMAP host (smtp.sharesImapPassword, from loadConfig: SMTP_HOST unset or the same
 * as IMAP_HOST; 2.1.1, CR10), so the IMAP password never goes to another host. Call after validateConfig reports no problems. Errors start with the variable that named the
 * credential.
 */
export async function resolvePasswords(config, { read = readCredential } = {}) {
  const cache = new Map();
  const get = async (variable, name) => {
    if (!cache.has(name)) {
      cache.set(
        name,
        read(name).catch((err) => {
          throw new Error(`${variable}: ${err.message}`);
        })
      );
    }
    return cache.get(name);
  };
  if (config.imap.passCredential) config.imap.pass = await get('IMAP_PASSWORD_CREDENTIAL', config.imap.passCredential);
  if (config.smtp.passCredential) config.smtp.pass = await get('SMTP_PASSWORD_CREDENTIAL', config.smtp.passCredential);
  else if (!config.smtp.pass && config.smtp.sharesImapPassword) config.smtp.pass = config.imap.pass;
  return config;
}
