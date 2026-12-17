#!/usr/bin/env bash
# SHAT-9258 — make the Ed25519 key that proves com.shatale to the official MCP Registry.
#
# Usage: scripts/mcp-registry-dns-key.sh <empty directory OUTSIDE this repository>
#
# Writes into that directory:
#   key.pem            the private key (mode 600) — keep it, it is the only copy;
#   private-key.hex    the same key as the hex the registry's publisher reads (mode 600) — paste it into
#                      the GitHub secret MCP_PRIVATE_KEY (environment mcp-registry), then delete the file;
#   txt-record.txt     the TXT record for the APEX of shatale.com (not a subdomain).
# Prints ONLY the TXT record. The private key is never printed.
#
# Needs OpenSSL 3 (Ed25519 in genpkey). macOS's /usr/bin/openssl is LibreSSL and fails with
# "Algorithm Ed25519 not found"; Homebrew's openssl@3 works (OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl).
set -euo pipefail

OUT="${1:?usage: $0 <empty directory outside the repository>}"
OPENSSL="${OPENSSL:-openssl}"

# Where `mkdir -p "$OUT"` will really put the key: the NEAREST EXISTING ANCESTOR of OUT resolved
# through symlinks (cd -P / pwd -P; GNU `realpath -m` is not on macOS), then the part that does not
# exist yet, as written. Resolving only OUT's parent let a target whose parent did not exist yet
# through, and mkdir then made it inside the tree. Fails when it cannot tell: a `..` after a
# directory that does not exist yet (mkdir creates that directory, then climbs out of it, so the
# text says nothing about where it lands), or an ancestor that is not a directory.
where_mkdir_puts() {
  local p="$1" tail="" part
  while [ ! -e "$p" ] && [ ! -L "$p" ]; do
    part="$(basename "$p")"
    [ "$part" = ".." ] && return 1
    tail="$part${tail:+/$tail}"
    p="$(dirname "$p")"
  done
  p="$(cd -P "$p" 2>/dev/null && pwd -P)" || return 1
  printf '%s%s\n' "${p%/}" "${tail:+/$tail}"
}
# Compared case-blind: macOS volumes are case-insensitive and `pwd -P` keeps the case as typed, so
# /users/... reaches the same tree as /Users/... On a case-sensitive disk this can only refuse more.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

if REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null)"; then
  REPO="$(lower "$(cd -P "$REPO" && pwd -P)")"
  TARGET="$(where_mkdir_puts "$OUT")" || {
    echo "refusing: cannot tell where $OUT would be made (a '..' after a directory that does not exist yet, or an ancestor that is not a directory)" >&2
    exit 2
  }
  case "$(lower "$TARGET")" in
    "$REPO"|"$REPO"/*) echo "refusing: $OUT is inside the repository; a key must never be committable" >&2; exit 2 ;;
  esac
fi
mkdir -p "$OUT"
if [ -n "$(ls -A "$OUT")" ]; then
  echo "refusing: $OUT is not empty (an existing key would be overwritten)" >&2
  exit 2
fi
umask 077

if ! "$OPENSSL" version | grep -q '^OpenSSL 3'; then
  echo "refusing: $("$OPENSSL" version) — Ed25519 needs OpenSSL 3 (set OPENSSL=...)" >&2
  exit 2
fi

"$OPENSSL" genpkey -algorithm Ed25519 -out "$OUT/key.pem"
"$OPENSSL" pkey -in "$OUT/key.pem" -noout -text | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n' > "$OUT/private-key.hex"
PUBLIC_KEY="$("$OPENSSL" pkey -in "$OUT/key.pem" -pubout -outform DER | tail -c 32 | base64)"
printf 'shatale.com. IN TXT "v=MCPv1; k=ed25519; p=%s"\n' "$PUBLIC_KEY" > "$OUT/txt-record.txt"
chmod 600 "$OUT/key.pem" "$OUT/private-key.hex"

# The hex must be the 32-byte seed: 64 hex characters, nothing else.
if ! grep -qE '^[0-9a-f]{64}$' "$OUT/private-key.hex"; then
  echo "refusing: the private key did not come out as 64 hex characters; nothing is usable" >&2
  exit 3
fi

cat "$OUT/txt-record.txt"
