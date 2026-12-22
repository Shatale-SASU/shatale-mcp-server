#!/usr/bin/env bash
# Installs the pre-push hook of this PUBLIC repository in THIS clone (SHAT-9474). Run it once in every clone, on
# every machine:
#
#   bash scripts/install-no-team-names-pre-push.sh /path/outside/the/clone/to/the/list
#
# The list is the same one extended regex as the CI step's PUBLIC_DENYLIST, kept in a file OUTSIDE the clone. The
# hook lives in the repository (scripts/hooks), so an update to it reaches every clone with the next pull.
set -euo pipefail

list=${1:?usage: install-no-team-names-pre-push.sh <file holding the list>}
top=$(git rev-parse --show-toplevel)
case "$(cd "$(dirname "$list")" && pwd)/" in
  "$top"/*) echo "the list must live outside this clone: inside it, one commit would publish it" >&2; exit 1 ;;
esac
[ -r "$list" ] || { echo "the list $list cannot be read" >&2; exit 1; }
# The list must be able to say no before its silence means anything (as the CI step checks).
for planted in "Executed""-by: someone-1" "Co-Authored""-By: Someone <noreply@example.com>"; do
  if ! printf '%s\n' "$planted" | grep -qiE -- "$(cat "$list")"; then
    echo "the list does not match a planted attribution line: it cannot refuse" >&2
    exit 1
  fi
done
git config shatale.publicDenylistFile "$(cd "$(dirname "$list")" && pwd)/$(basename "$list")"
git config core.hooksPath scripts/hooks
echo "pre-push hook installed in $top (core.hooksPath=scripts/hooks, list $(git config --get shatale.publicDenylistFile))"
