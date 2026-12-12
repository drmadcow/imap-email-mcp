/**
 * IMAP Email MCP Server: the mail password from the OS credential store (B8).
 *
 * IMAP_PASSWORD_CREDENTIAL / SMTP_PASSWORD_CREDENTIAL name a stored credential; index.js reads it once at startup
 * and the password is held only in memory. Each platform's fixed command runs through execFile (never a shell, the
 * arguments as an array), with no native dependency:
 * - Windows: powershell.exe under %SystemRoot%, -EncodedCommand with a script that calls CredReadW (a Generic
 *   credential). The name reaches the script as an environment variable of the child, never in the script text.
 * - macOS: /usr/bin/security find-generic-password -s <name> -w
 * - Linux (and other Unix): secret-tool lookup service <name> (libsecret)
 * The password never appears in a log, an error, a tool result or a command line: errors name the credential and how
 * to create it, never the value, and never repeat the command's output.
 *
 * @license MIT
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { win32 as winPath } from 'node:path';

/** How long one read may take: 30 s (a keyring may be waiting to be unlocked). */
export const CREDENTIAL_TIMEOUT_MS = 30000;
/** The environment variable that carries the credential's name to the Windows script. */
export const WINDOWS_NAME_VAR = 'IMAP_EMAIL_MCP_CREDENTIAL_NAME';
/** The Windows script's exit code when no Generic credential has the name. */
const WINDOWS_NOT_FOUND_EXIT = 2;
/** The Windows script's exit code when CredReadW fails for another reason (the Windows error is not shown). */
const WINDOWS_READ_FAILED_EXIT = 3;
/** security's exit code for errSecItemNotFound. */
const MACOS_NOT_FOUND_EXIT = 44;

const HOW_TO_CREATE = 'Create it with save-password.ps1 (Windows) or save-password.sh (macOS, Linux); see the README, "Keeping your password out of the config"';

/**
 * The Windows reader. It reads the name from $env:IMAP_EMAIL_MCP_CREDENTIAL_NAME, so no value is ever part of the
 * script, and writes the password to stdout as UTF-8 bytes with no newline (the console's code page would garble
 * non-ASCII). Exit 2: no Generic credential has that name; exit 3: CredReadW failed otherwise.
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
  public static byte[] Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) return null;
      throw new Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] blob = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, blob, 0, c.CredentialBlobSize);
      return blob;
    } finally {
      CredFree(p);
    }
  }
}
'@
try { $blob = [ImapEmailMcpCredRead]::Read($env:${WINDOWS_NAME_VAR}) } catch { exit ${WINDOWS_READ_FAILED_EXIT} }
if ($null -eq $blob) { exit ${WINDOWS_NOT_FOUND_EXIT} }
$bytes = [System.Text.Encoding]::UTF8.GetBytes([System.Text.Encoding]::Unicode.GetString($blob))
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

/**
 * The fixed command that reads the credential `name` on `platform`: { file, args, options }. execFile runs it with
 * no shell. On Windows the name is only in options.env; elsewhere it is one array argument.
 */
export function credentialCommand(name, { platform = process.platform, env = process.env } = {}) {
  const base = { timeout: CREDENTIAL_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'buffer' };
  if (platform === 'win32') {
    const root = envGet(env, 'SystemRoot');
    const systemRoot = typeof root === 'string' && winPath.isAbsolute(root) ? root : 'C:\\Windows';
    const childEnv = {};
    for (const [k, v] of Object.entries(env || {})) {
      if (!CHILD_ENV_DROPPED.has(k.toUpperCase())) childEnv[k] = v;
    }
    childEnv[WINDOWS_NAME_VAR] = name;
    return {
      file: winPath.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
      options: { ...base, env: childEnv },
    };
  }
  if (platform === 'darwin') {
    return { file: '/usr/bin/security', args: ['find-generic-password', '-s', name, '-w'], options: base };
  }
  return { file: 'secret-tool', args: ['lookup', 'service', name], options: base };
}

/**
 * Exactly one trailing newline (\n or \r\n) dropped. Only for macOS: `security -w` always ends its output with one,
 * while secret-tool adds one only when writing to a terminal and the Windows script writes none, so there the
 * output is the password as stored (a stored trailing newline is kept).
 */
export function trimOneNewline(text) {
  if (text.endsWith('\r\n')) return text.slice(0, -2);
  if (text.endsWith('\n')) return text.slice(0, -1);
  return text;
}

/** Why a read failed, without the command's output (which could hold the password). */
function failureReason(err, platform) {
  if (err && err.code === 'ENOENT') {
    if (platform === 'win32') return 'powershell.exe was not found';
    if (platform === 'darwin') return '/usr/bin/security was not found';
    return 'secret-tool was not found: install libsecret-tools (Debian, Ubuntu) or libsecret (Fedora, Arch)';
  }
  if (err && (err.killed || err.signal)) return `it took longer than ${CREDENTIAL_TIMEOUT_MS / 1000} s (is the keyring locked?)`;
  if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'the stored value is too large';
  const exit = err && typeof err.code === 'number' ? err.code : null;
  if (platform === 'win32' && exit === WINDOWS_NOT_FOUND_EXIT) return 'no Generic credential has this name';
  if (platform === 'win32' && exit === WINDOWS_READ_FAILED_EXIT) return 'Credential Manager refused the read (exit 3)';
  if (platform === 'darwin' && exit === MACOS_NOT_FOUND_EXIT) return 'no Keychain item has this service name';
  if (platform !== 'win32' && platform !== 'darwin' && exit === 1) {
    return 'not found, or the keyring could not be read (exit 1)';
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
      execFile(file, args, options, (err, stdout) => {
        if (err) return fail(failureReason(err, platform));
        const out = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
        const text = platform === 'darwin' ? trimOneNewline(out) : out;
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
 * IMAP_PASSWORD. Call after validateConfig reports no problems. Errors start with the variable that named the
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
  else if (!config.smtp.pass) config.smtp.pass = config.imap.pass;
  return config;
}
