<#
.SYNOPSIS
  Saves the mail password for imap-email-mcp in Windows Credential Manager, or removes it.

.DESCRIPTION
  Stores the password as a Generic credential under the name you give, so the MCP client's config holds only
  IMAP_PASSWORD_CREDENTIAL=<name> (or SMTP_PASSWORD_CREDENTIAL=<name>) instead of the password.

  The password is asked for without echo and twice, to catch typos; it is never a command-line argument. With
  standard input redirected, one line is read from it instead (for scripting). After saving, the credential is read
  back and compared, without printing it. Windows PowerShell 5.1 pipes text as ASCII ($OutputEncoding), so a piped
  password's non-ASCII characters arrive as "?": type it at the prompt instead (the script warns about a "?").

  The credential's user name is imap-email-mcp: the server reads only a credential with that user name, so another
  program's credential under the same name is never sent to a mail server.

  The script only replaces or removes a credential it created itself (marked by its comment), so a name that is
  already used by another program's credential is refused.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File save-password.ps1 imap-email-mcp

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File save-password.ps1 imap-email-mcp --remove

.NOTES
  Written for imap-email-mcp. MIT License.
#>

$ErrorActionPreference = 'Stop'
$Marker = 'imap-email-mcp mail password (save-password.ps1)'

# A line as UTF-8 bytes on standard output (or with -ToError, standard error), whatever the console code page: a name
# with non-ASCII characters then reaches a pipe or a file as written (Write-Output and [Console]::Error would encode
# it in the OEM code page), as credentials.js's reader does, and the same in a failure as in the JSON line.
function Write-Utf8Line([string]$text, [switch]$ToError) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($text + [Environment]::NewLine)
  $out = if ($ToError) { [Console]::OpenStandardError() } else { [Console]::OpenStandardOutput() }
  $out.Write($bytes, 0, $bytes.Length)
  $out.Flush()
}

function Show-Usage {
  Write-Utf8Line -ToError ('Usage: save-password.ps1 <credential-name> [--remove]')
  Write-Utf8Line -ToError ('  Saves the mail password in Windows Credential Manager under <credential-name>,')
  Write-Utf8Line -ToError ('  or with --remove deletes it. The password is asked for; it is never an argument.')
}

$name = $null
$remove = $false
foreach ($a in $args) {
  $s = [string]$a
  if ($s -in @('--remove', '-remove', '/remove')) { $remove = $true }
  elseif ($s -in @('--help', '-help', '-h', '-?', '/?')) { Show-Usage; exit 0 }
  elseif ($null -eq $name -and -not $s.StartsWith('-')) { $name = $s }
  else { Show-Usage; exit 64 }
}
if ([string]::IsNullOrWhiteSpace($name)) { Show-Usage; exit 64 }
$name = $name.Trim()
if ($name.Contains([char]0)) { Write-Utf8Line -ToError ('The name must not contain a NUL character.'); exit 64 }

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ImapEmailMcpSavePassword {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL_IN {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL_OUT {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWriteW(ref CREDENTIAL_IN credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr buffer);
  private const int GENERIC = 1;
  private const int NOT_FOUND = 1168;

  // Whether a Generic credential has the name; its comment in comment (null if none).
  public static bool Exists(string target, out string comment) {
    comment = null;
    IntPtr p;
    if (!CredReadW(target, GENERIC, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == NOT_FOUND) return false;
      throw new Win32Exception(e);
    }
    try {
      CREDENTIAL_OUT c = (CREDENTIAL_OUT)Marshal.PtrToStructure(p, typeof(CREDENTIAL_OUT));
      comment = c.Comment == IntPtr.Zero ? null : Marshal.PtrToStringUni(c.Comment);
      return true;
    } finally {
      CredFree(p);
    }
  }

  // Whether the stored value equals secret; the value itself never leaves this method.
  public static bool Matches(string target, string secret) {
    IntPtr p;
    if (!CredReadW(target, GENERIC, 0, out p)) return false;
    try {
      CREDENTIAL_OUT c = (CREDENTIAL_OUT)Marshal.PtrToStructure(p, typeof(CREDENTIAL_OUT));
      byte[] blob = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, blob, 0, c.CredentialBlobSize);
      bool same = System.Text.Encoding.Unicode.GetString(blob) == secret;
      Array.Clear(blob, 0, blob.Length);
      return same;
    } finally {
      CredFree(p);
    }
  }

  public static void Write(string target, string secret, string comment) {
    byte[] blob = System.Text.Encoding.Unicode.GetBytes(secret);
    if (blob.Length > 2560) throw new ArgumentException("The password is too long for Credential Manager (at most 1280 characters).");
    CREDENTIAL_IN c = new CREDENTIAL_IN();
    c.Type = GENERIC;
    c.TargetName = target;
    c.Comment = comment;
    c.UserName = "imap-email-mcp";
    c.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE: kept across sign-outs, on this computer only
    c.CredentialBlobSize = blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(Math.Max(blob.Length, 1));
    try {
      Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
      if (!CredWriteW(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      Marshal.Copy(new byte[blob.Length], 0, c.CredentialBlob, blob.Length);
      Marshal.FreeHGlobal(c.CredentialBlob);
      Array.Clear(blob, 0, blob.Length);
    }
  }

  public static bool Delete(string target) {
    if (CredDeleteW(target, GENERIC, 0)) return true;
    int e = Marshal.GetLastWin32Error();
    if (e == NOT_FOUND) return false;
    throw new Win32Exception(e);
  }
}
'@

$comment = $null
$exists = [ImapEmailMcpSavePassword]::Exists($name, [ref]$comment)
$shown = '"' + $name + '"'
if ($exists -and $comment -ne $Marker) {
  Write-Utf8Line -ToError ("A credential named $shown already exists and was not made by this script; it was left alone.")
  Write-Utf8Line -ToError ('Choose another name, or change it in Control Panel > Credential Manager > Windows Credentials.')
  exit 1
}

if ($remove) {
  if (-not $exists) { Write-Utf8Line -ToError ("No credential named $shown; nothing removed."); exit 1 }
  [void][ImapEmailMcpSavePassword]::Delete($name)
  Write-Utf8Line "Removed the credential $shown from Windows Credential Manager."
  exit 0
}

function Read-Secret([string]$prompt) {
  $secure = Read-Host -Prompt $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr) }
}

if ([Console]::IsInputRedirected) {
  # One line of UTF-8 (the console's code page would garble non-ASCII).
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding $false))
  $password = $reader.ReadLine()
  if ($null -eq $password) { $password = '' }
  # Windows PowerShell 5.1 pipes text to a program in $OutputEncoding (ASCII by default), so every non-ASCII character
  # of a piped password arrives as "?" and can't be told from a real one (2.1.1, CR6). Saved as read, with a warning.
  if ($password.Contains('?')) {
    Write-Utf8Line -ToError ('Warning: the password read from standard input has a "?". If you piped it from Windows PowerShell 5.1, its non-ASCII')
    Write-Utf8Line -ToError ('characters may have become "?": run the script without a pipe and type it, or first set')
    Write-Utf8Line -ToError ('$OutputEncoding = New-Object System.Text.UTF8Encoding $false')
  }
} else {
  $password = Read-Secret "Mail password for $shown"
  $again = Read-Secret 'Again, to confirm'
  if ($password -cne $again) { Write-Utf8Line -ToError ('The two entries differ; nothing was saved.'); exit 1 }
  $again = $null
}
if ($password -eq '') { Write-Utf8Line -ToError ('The password is empty; nothing was saved.'); exit 1 }

[ImapEmailMcpSavePassword]::Write($name, $password, $Marker)
$ok = [ImapEmailMcpSavePassword]::Matches($name, $password)
$password = $null
if (-not $ok) { Write-Utf8Line -ToError ("Saved $shown, but reading it back did not give the same value."); exit 1 }

Write-Utf8Line "Saved the password as $shown in Windows Credential Manager and read it back (not shown)."
# The name as a JSON string, for the client's config file (a name may hold spaces, quotes or a backslash).
$json = ConvertTo-Json -InputObject $name -Compress
Write-Utf8Line 'Use it in the MCP server''s environment instead of IMAP_PASSWORD (or SMTP_PASSWORD), e.g. in the client''s JSON config:'
Write-Utf8Line ('  "IMAP_PASSWORD_CREDENTIAL": ' + $json)
