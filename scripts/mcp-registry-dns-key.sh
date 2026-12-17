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

if git -C "$(dirname "$0")" rev-parse --show-toplevel >/dev/null 2>&1; then
  REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
  case "$(cd "$(dirname "$OUT")" 2>/dev/null && pwd)/$(basename "$OUT")" in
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
