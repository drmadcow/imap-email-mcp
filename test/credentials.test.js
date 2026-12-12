/**
 * B8: the mail password from the OS credential store (credentials.js, loadConfig/validateConfig, index.js).
 * The reader is driven through an injected execFile on every OS; one real round-trip through Windows Credential
 * Manager runs only on Windows (it writes a uniquely named test credential and deletes it in a finally).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  CREDENTIAL_TIMEOUT_MS,
  WINDOWS_NAME_VAR,
  WINDOWS_SCRIPT,
  credentialCommand,
  readCredential,
  resolvePasswords,
  trimOneNewline,
} from '../credentials.js';
import { loadConfig, validateConfig } from '../server.js';

const SECRET = 'S3cret-pw "q" $(x)';
/** A name with every character a shell or script would treat specially, including a line break. */
const AWKWARD = `it's "x"; $(rm -rf ~)\nline2`;

/** A fake execFile that records its call and answers with (err, stdout). */
function fakeExec(answer) {
  const calls = [];
  const fn = (file, args, options, cb) => {
    calls.push({ file, args, options });
    const [err, stdout] = typeof answer === 'function' ? answer({ file, args, options }) : answer;
    setImmediate(() => cb(err, stdout === undefined ? undefined : Buffer.from(stdout, 'utf8'), Buffer.alloc(0)));
  };
  fn.calls = calls;
  return fn;
}

/** The script text an -EncodedCommand argument carries. */
function decoded(args) {
  const i = args.indexOf('-EncodedCommand');
  return Buffer.from(args[i + 1], 'base64').toString('utf16le');
}

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
}

describe('credential store: the command per platform (B8)', () => {
  it('Windows: powershell.exe under SystemRoot, -NoProfile -NonInteractive -EncodedCommand, no shell', () => {
    const { file, args, options } = credentialCommand('imap', { platform: 'win32', env: { SystemRoot: 'D:\\Win' } });
    assert.equal(file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    assert.equal(args.length, 4);
    assert.equal(decoded(args), WINDOWS_SCRIPT);
    assert.match(WINDOWS_SCRIPT, /CredReadW/);
    assert.match(WINDOWS_SCRIPT, /Add-Type/);
    assert.equal(options.shell, undefined);
    assert.equal(options.timeout, CREDENTIAL_TIMEOUT_MS);
    assert.equal(CREDENTIAL_TIMEOUT_MS, 30000);
    // SystemRoot is found whatever its case; a missing or relative one falls back to C:\Windows.
    assert.equal(credentialCommand('n', { platform: 'win32', env: { SYSTEMROOT: 'E:\\W' } }).file, 'E:\\W\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(credentialCommand('n', { platform: 'win32', env: { SystemRoot: 'rel' } }).file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(credentialCommand('n', { platform: 'win32', env: {} }).file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('Windows: the name goes to the child by environment, unchanged, and never into the script or arguments', () => {
    const env = { SystemRoot: 'C:\\Windows', Path: 'C:\\x', IMAP_PASSWORD: 'p1', smtp_password: 'p2', [WINDOWS_NAME_VAR.toLowerCase()]: 'stale' };
    const { args, options } = credentialCommand(AWKWARD, { platform: 'win32', env });
    assert.equal(options.env[WINDOWS_NAME_VAR], AWKWARD);
    const script = decoded(args);
    for (const piece of [AWKWARD, "it's", '"x"', '$(rm', 'line2']) {
      assert.ok(!script.includes(piece), `script text holds ${JSON.stringify(piece)}`);
      assert.ok(!args.some((a) => a.includes(piece)), `an argument holds ${JSON.stringify(piece)}`);
    }
    assert.ok(script.includes(`$env:${WINDOWS_NAME_VAR}`), 'the script reads the name from the environment');
    // The child keeps the rest of the environment but never gets a password variable or a stale name.
    assert.equal(options.env.Path, 'C:\\x');
    assert.equal(options.env.IMAP_PASSWORD, undefined);
    assert.equal(options.env.smtp_password, undefined);
    assert.deepEqual(Object.keys(options.env).filter((k) => k.toUpperCase() === WINDOWS_NAME_VAR), [WINDOWS_NAME_VAR]);
  });

  it('macOS: /usr/bin/security find-generic-password -s <name> -w', () => {
    const { file, args, options } = credentialCommand(AWKWARD, { platform: 'darwin', env: {} });
    assert.equal(file, '/usr/bin/security');
    assert.deepEqual(args, ['find-generic-password', '-s', AWKWARD, '-w']);
    assert.equal(options.shell, undefined);
    assert.equal(options.timeout, 30000);
  });

  it('Linux: secret-tool lookup service <name>', () => {
    const { file, args, options } = credentialCommand(AWKWARD, { platform: 'linux', env: {} });
    assert.equal(file, 'secret-tool');
    assert.deepEqual(args, ['lookup', 'service', AWKWARD]);
    assert.equal(options.shell, undefined);
    assert.equal(options.timeout, 30000);
  });

  it('readCredential runs that command through execFile, the name reaching it unchanged', async () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const exec = fakeExec([null, SECRET]);
      assert.equal(await readCredential(AWKWARD, { platform, env: { SystemRoot: 'C:\\Windows' }, execFile: exec }), SECRET);
      assert.equal(exec.calls.length, 1);
      const expected = credentialCommand(AWKWARD, { platform, env: { SystemRoot: 'C:\\Windows' } });
      assert.equal(exec.calls[0].file, expected.file, platform);
      assert.deepEqual(exec.calls[0].args, expected.args, platform);
      assert.deepEqual(exec.calls[0].options, expected.options, platform);
    }
  });
});

describe('credential store: reading the output and the failures (B8)', () => {
  it('stdout loses exactly one trailing newline', async () => {
    assert.equal(trimOneNewline('pw\n'), 'pw');
    assert.equal(trimOneNewline('pw\r\n'), 'pw');
    assert.equal(trimOneNewline('pw\n\n'), 'pw\n');
    assert.equal(trimOneNewline('pw'), 'pw');
    assert.equal(trimOneNewline(' pw '), ' pw ', 'spaces are part of a password');
    const read = (out) => readCredential('n', { platform: 'darwin', env: {}, execFile: fakeExec([null, out]) });
    assert.equal(await read(`${SECRET}\n`), SECRET);
    assert.equal(await read(`${SECRET}\n\n`), `${SECRET}\n`);
    assert.equal(await read('pässwörd ✓\n'), 'pässwörd ✓', 'UTF-8 output');
  });

  it('a non-zero exit, a timeout, a missing tool or an empty value is an error naming the credential, never the value', async () => {
    const cases = [
      ['win32', Object.assign(new Error(`Command failed: ${SECRET}`), { code: 2 }), /no Generic credential has this name/],
      ['win32', Object.assign(new Error('x'), { code: 1 }), /the command failed \(exit 1\)/],
      ['darwin', Object.assign(new Error('x'), { code: 44 }), /no Keychain item has this service name/],
      ['linux', Object.assign(new Error('x'), { code: 1 }), /not found, or the keyring could not be read \(exit 1\)/],
      ['linux', Object.assign(new Error('x'), { code: 'ENOENT' }), /secret-tool was not found: install libsecret-tools/],
      ['darwin', Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM', code: null }), /longer than 30 s/],
      ['win32', Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM', code: null }), /longer than 30 s/],
      ['linux', null, /it is empty/],
    ];
    for (const [platform, err, reason] of cases) {
      // The fake prints the password even when it fails: none of it may reach the error.
      const exec = fakeExec([err, err ? `${SECRET}\n` : '\n']);
      const e = await rejection(readCredential(AWKWARD, { platform, env: {}, execFile: exec }));
      assert.match(e.message, reason, `${platform}: ${e.message}`);
      assert.ok(e.message.includes(JSON.stringify(AWKWARD)), 'names the credential');
      assert.match(e.message, /save-password\.ps1.*save-password\.sh/, 'says how to create it');
      assert.ok(!e.message.includes('S3cret'), `the password leaked: ${e.message}`);
      assert.equal(e.cause, undefined, 'no cause carrying the output');
      assert.ok(!JSON.stringify(Object.entries(e)).includes('S3cret'));
    }
  });

  it('an execFile that throws (e.g. a bad argument) is an error too', async () => {
    const exec = () => {
      throw Object.assign(new TypeError('bad'), { code: 'ERR_INVALID_ARG_VALUE' });
    };
    const e = await rejection(readCredential('n', { platform: 'linux', env: {}, execFile: exec }));
    assert.match(e.message, /Could not read the credential "n" from the Secret Service keyring: the command failed\./);
  });
});

describe('IMAP_PASSWORD_CREDENTIAL and SMTP_PASSWORD_CREDENTIAL at startup (B8)', () => {
  const base = { IMAP_HOST: 'h', IMAP_USER: 'u' };

  it('a credential name stands in for the password; blank is unset; the name is trimmed', () => {
    const cfg = loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: ' imap-mail ' });
    assert.deepEqual(validateConfig(cfg), []);
    assert.equal(cfg.imap.passCredential, 'imap-mail');
    assert.equal(cfg.imap.pass, undefined);
    assert.equal(cfg.smtp.passCredential, null);
    assert.equal(loadConfig({ ...base, IMAP_PASSWORD: 'p', IMAP_PASSWORD_CREDENTIAL: '  ' }).imap.passCredential, null);
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD: 'p', IMAP_PASSWORD_CREDENTIAL: '  ' })), []);
  });

  it('neither a password nor a credential name is a missing-variable problem', () => {
    assert.deepEqual(validateConfig(loadConfig(base)), [
      'Missing required environment variables: IMAP_PASSWORD (or IMAP_PASSWORD_CREDENTIAL)',
    ]);
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: ' ' })), [
      'Missing required environment variables: IMAP_PASSWORD (or IMAP_PASSWORD_CREDENTIAL)',
    ]);
    // An SMTP credential alone does not stand in for the IMAP password.
    assert.deepEqual(validateConfig(loadConfig({ ...base, SMTP_PASSWORD_CREDENTIAL: 's' })), [
      'Missing required environment variables: IMAP_PASSWORD (or IMAP_PASSWORD_CREDENTIAL)',
    ]);
  });

  it('both a password and a credential name is ambiguous, for IMAP and for SMTP, and the problem shows no password', () => {
    const problems = validateConfig(
      loadConfig({ ...base, IMAP_PASSWORD: 'imap-secret', IMAP_PASSWORD_CREDENTIAL: 'a', SMTP_PASSWORD: 'smtp-secret', SMTP_PASSWORD_CREDENTIAL: 'b' })
    );
    assert.deepEqual(problems, [
      'IMAP_PASSWORD and IMAP_PASSWORD_CREDENTIAL are both set: set only one',
      'SMTP_PASSWORD and SMTP_PASSWORD_CREDENTIAL are both set: set only one',
    ]);
    // A literal IMAP password with an SMTP credential (or the other way round) is fine.
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD: 'p', SMTP_PASSWORD_CREDENTIAL: 's' })), []);
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: 'i', SMTP_PASSWORD: 's' })), []);
  });

  it('a name starting with "-" or holding a NUL is refused (it could read as an option)', () => {
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: '-w' })), [
      'IMAP_PASSWORD_CREDENTIAL must not start with "-" or contain a NUL character',
    ]);
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD: 'p', SMTP_PASSWORD_CREDENTIAL: 'a\0b' })), [
      'SMTP_PASSWORD_CREDENTIAL must not start with "-" or contain a NUL character',
    ]);
    assert.deepEqual(validateConfig(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: AWKWARD })), [], 'other characters are fine');
  });

  it('resolvePasswords reads each named credential once; SMTP falls back to the IMAP password', async () => {
    const reads = [];
    const read = async (name) => {
      reads.push(name);
      return `pw-of-${name}`;
    };
    const one = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: 'mail' }), { read });
    assert.deepEqual([one.imap.pass, one.smtp.pass], ['pw-of-mail', 'pw-of-mail']);
    assert.deepEqual(reads, ['mail']);

    reads.length = 0;
    const two = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: 'i', SMTP_PASSWORD_CREDENTIAL: 's' }), { read });
    assert.deepEqual([two.imap.pass, two.smtp.pass], ['pw-of-i', 'pw-of-s']);
    assert.deepEqual(reads, ['i', 's']);

    reads.length = 0;
    const same = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: 'x', SMTP_PASSWORD_CREDENTIAL: 'x' }), { read });
    assert.deepEqual([same.imap.pass, same.smtp.pass], ['pw-of-x', 'pw-of-x']);
    assert.deepEqual(reads, ['x'], 'one read for a shared name');

    reads.length = 0;
    const literal = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD: 'lit', SMTP_PASSWORD_CREDENTIAL: 's' }), { read });
    assert.deepEqual([literal.imap.pass, literal.smtp.pass], ['lit', 'pw-of-s']);
    const smtpLiteral = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD_CREDENTIAL: 'i', SMTP_PASSWORD: 'slit' }), { read });
    assert.deepEqual([smtpLiteral.imap.pass, smtpLiteral.smtp.pass], ['pw-of-i', 'slit']);

    reads.length = 0;
    const none = await resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD: 'a', SMTP_PASSWORD: 'b' }), { read });
    assert.deepEqual([none.imap.pass, none.smtp.pass, reads], ['a', 'b', []], 'no credential, no read');
  });

  it('a failed read is an error starting with the variable that named it', async () => {
    const read = async (name) => {
      throw new Error(`Could not read the credential "${name}"`);
    };
    const e = await rejection(resolvePasswords(loadConfig({ ...base, IMAP_PASSWORD: 'p', SMTP_PASSWORD_CREDENTIAL: 's' }), { read }));
    assert.equal(e.message, 'SMTP_PASSWORD_CREDENTIAL: Could not read the credential "s"');
  });

  it('index.js stops at startup with the credential named when it cannot be read', async () => {
    const name = `imap-email-mcp-test-missing-${randomUUID()}`;
    const env = { ...process.env, IMAP_HOST: '127.0.0.1', IMAP_USER: 'u', IMAP_PASSWORD_CREDENTIAL: name };
    for (const k of ['IMAP_PASSWORD', 'SMTP_PASSWORD', 'SMTP_PASSWORD_CREDENTIAL']) delete env[k];
    const child = spawn(process.execPath, [fileURLToPath(new URL('../index.js', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 1, stderr);
    assert.match(stderr, new RegExp(`^IMAP_PASSWORD_CREDENTIAL: Could not read the credential "${name}"`, 'm'));
    assert.doesNotMatch(stderr, /running on stdio/);
  });
});

/** Runs a PowerShell script with the given extra environment; resolves { code, stdout, stderr }. */
function powershell(script, extraEnv) {
  const { file } = credentialCommand('x', { platform: 'win32' });
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  return new Promise((resolve) => {
    execFile(file, args, { env: { ...process.env, ...extraEnv }, timeout: 60000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code ?? 'killed' : 0, stdout, stderr })
    );
  });
}

/** Test-only helpers: CredWriteW / CredDeleteW for a Generic credential, the name and value from the environment. */
const TEST_CRED_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ImapEmailMcpTestCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDeleteW(string target, int type, int flags);
  public static void Write(string target, string secret) {
    byte[] blob = System.Text.Encoding.Unicode.GetBytes(secret);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.Persist = 1; c.UserName = "imap-email-mcp-test";
    c.Comment = "imap-email-mcp test credential (deleted by the test)";
    c.CredentialBlobSize = blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
      if (!CredWriteW(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      Marshal.FreeHGlobal(c.CredentialBlob);
    }
  }
  public static bool Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return true;
    int e = Marshal.GetLastWin32Error();
    if (e == 1168) return false;
    throw new Win32Exception(e);
  }
}
'@
if ($env:TEST_CRED_ACTION -eq 'write') { [ImapEmailMcpTestCred]::Write($env:TEST_CRED_NAME, $env:TEST_CRED_VALUE) }
elseif ($env:TEST_CRED_ACTION -eq 'delete') { if (-not [ImapEmailMcpTestCred]::Delete($env:TEST_CRED_NAME)) { exit 3 } }
else { exit 64 }
`;

describe('credential store: a real round-trip through Windows Credential Manager (B8)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  it('a Generic credential written with CredWriteW is read back by the server\'s reader, then deleted', async () => {
    // Unique and test-only; the name has the awkward characters, the value non-ASCII, spaces and quotes.
    const name = `imap-email-mcp-test-${randomUUID()} it's "q"; $(x)\nline2`;
    const value = `pw-${randomUUID()} ünï ✓ "q" $(y)`;
    let written = false;
    try {
      const w = await powershell(TEST_CRED_SCRIPT, { TEST_CRED_ACTION: 'write', TEST_CRED_NAME: name, TEST_CRED_VALUE: value });
      written = w.code === 0;
      assert.equal(w.code, 0, w.stderr);
      assert.equal(await readCredential(name), value);
      const loaded = await resolvePasswords(loadConfig({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD_CREDENTIAL: name }));
      assert.deepEqual([loaded.imap.pass, loaded.smtp.pass], [value, value]);
    } finally {
      // Always try the delete (a failed write may still have stored it); 3 = there was nothing to delete.
      const d = await powershell(TEST_CRED_SCRIPT, { TEST_CRED_ACTION: 'delete', TEST_CRED_NAME: name });
      assert.ok(d.code === 0 || (!written && d.code === 3), `the test credential was not deleted: ${d.stderr}`);
    }
    const gone = await rejection(readCredential(name));
    assert.match(gone.message, /no Generic credential has this name/);
    assert.ok(!gone.message.includes(value));
  });
});
