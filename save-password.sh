#!/usr/bin/env bash
# Saves the mail password for imap-email-mcp in the macOS Keychain or the Linux Secret Service keyring, or removes it.
#
#   ./save-password.sh <credential-name>            save (asks for the password; it is never an argument)
#   ./save-password.sh <credential-name> --remove   delete it
#
# Then set IMAP_PASSWORD_CREDENTIAL=<credential-name> (or SMTP_PASSWORD_CREDENTIAL) instead of IMAP_PASSWORD.
# macOS: a generic password item, service <credential-name>, account imap-email-mcp; `security` asks for the
#   password itself (twice, no echo).
# Linux: a Secret Service item with the attributes service=<credential-name> application=imap-email-mcp, via
#   secret-tool (package libsecret-tools on Debian/Ubuntu, libsecret on Fedora/Arch). The password is asked twice
#   without echo, or read as one line from standard input when that is not a terminal, and handed to secret-tool on
#   its standard input. After saving, the item is read back without printing it.
# On Windows use save-password.ps1.
#
# Written for imap-email-mcp. MIT License.

set -euo pipefail

ACCOUNT=imap-email-mcp

usage() {
  echo "Usage: $0 <credential-name> [--remove]" >&2
  echo "  Saves the mail password under <credential-name>, or with --remove deletes it." >&2
  echo "  The password is asked for; it is never an argument." >&2
}

name=''
remove=0
for arg in "$@"; do
  case "$arg" in
    --remove) remove=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage; exit 64 ;;
    *)
      if [ -n "$name" ]; then usage; exit 64; fi
      name=$arg
      ;;
  esac
done
# Trimmed, as the server trims IMAP_PASSWORD_CREDENTIAL.
name="${name#"${name%%[![:space:]]*}"}"
name="${name%"${name##*[![:space:]]}"}"
if [ -z "$name" ]; then usage; exit 64; fi

case "$(uname -s)" in
  Darwin) platform=macos ;;
  MINGW*|MSYS*|CYGWIN*) echo "On Windows use save-password.ps1." >&2; exit 1 ;;
  *) platform=secret-service ;;
esac

if [ "$platform" = secret-service ] && ! command -v secret-tool >/dev/null 2>&1; then
  echo "secret-tool was not found: install libsecret-tools (Debian, Ubuntu) or libsecret (Fedora, Arch)." >&2
  exit 1
fi

# Whether any item has this service name (since 2.1.1 the server reads only an item with account / application imap-email-mcp), and whether one of
# this script's own (account / application imap-email-mcp) does. Neither shows a value: security without -w or -g
# prints only attributes, and secret-tool's output goes to /dev/null.
any_item() {
  if [ "$platform" = macos ]; then
    /usr/bin/security find-generic-password -s "$name" >/dev/null 2>&1
  else
    secret-tool lookup service "$name" >/dev/null 2>&1
  fi
}
own_item() {
  if [ "$platform" = macos ]; then
    /usr/bin/security find-generic-password -s "$name" -a "$ACCOUNT" >/dev/null 2>&1
  else
    secret-tool lookup service "$name" application "$ACCOUNT" >/dev/null 2>&1
  fi
}

# Another program's item under this name: two items under one name are confusing, so leave it and stop.
if ! own_item && any_item; then
  echo "A credential named \"$name\" already exists and was not made by this script; it was left alone." >&2
  echo "Choose another name." >&2
  exit 1
fi

if [ "$remove" = 1 ]; then
  if ! own_item; then
    echo "No credential named \"$name\" made by this script; nothing removed." >&2
    exit 1
  fi
  if [ "$platform" = macos ]; then
    /usr/bin/security delete-generic-password -s "$name" -a "$ACCOUNT" >/dev/null
  else
    secret-tool clear service "$name" application "$ACCOUNT"
  fi
  echo "Removed the credential \"$name\"."
  exit 0
fi

if [ "$platform" = macos ]; then
  # -w as the last option makes security prompt for the password (twice, without echo). -U replaces this script's
  # own item (same service and account); another program's item under the name was refused above.
  /usr/bin/security add-generic-password -U -s "$name" -a "$ACCOUNT" -l "imap-email-mcp: $name" -w
  if ! /usr/bin/security find-generic-password -s "$name" -a "$ACCOUNT" -w >/dev/null 2>&1; then
    echo "Saved \"$name\", but it could not be read back." >&2
    exit 1
  fi
  store='the macOS Keychain'
else
  if [ -t 0 ]; then
    IFS= read -r -s -p "Mail password for \"$name\": " password; echo >&2
    IFS= read -r -s -p "Again, to confirm: " again; echo >&2
    if [ "$password" != "$again" ]; then
      echo "The two entries differ; nothing was saved." >&2
      exit 1
    fi
    unset again
  else
    IFS= read -r password || true
    password="${password%$'\r'}"
  fi
  if [ -z "$password" ]; then
    echo "The password is empty; nothing was saved." >&2
    exit 1
  fi
  # printf is a shell builtin: the password goes down the pipe, never into a process's arguments.
  printf '%s' "$password" | secret-tool store --label="imap-email-mcp: $name" service "$name" application "$ACCOUNT"
  if [ "$(secret-tool lookup service "$name" application "$ACCOUNT")" != "$password" ]; then
    unset password
    echo "Saved \"$name\", but reading it back did not give the same value." >&2
    exit 1
  fi
  unset password
  store='the Secret Service keyring'
fi

echo "Saved the password as \"$name\" in $store and read it back (not shown)."
# The name as a JSON string, for the client's config file: backslash and quote escaped, and every control character
# (0x01-0x1F; a NUL can't be in an argument) as \u00XX. The replacements are quoted, so they are taken literally.
json_string() {
  local s=$1 bs='\' q='"' i c u
  s=${s//"$bs"/"$bs$bs"}
  s=${s//"$q"/"$bs$q"}
  for ((i = 1; i < 32; i++)); do
    printf -v c "\\$(printf '%03o' "$i")"
    printf -v u '\\u%04x' "$i"
    s=${s//"$c"/"$u"}
  done
  printf '"%s"' "$s"
}
echo "Use it in the MCP server's environment instead of IMAP_PASSWORD (or SMTP_PASSWORD), e.g. in the client's JSON config:"
echo "  \"IMAP_PASSWORD_CREDENTIAL\": $(json_string "$name")"
