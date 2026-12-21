#!/usr/bin/env bash
# This repository is PUBLIC. A NEW commit must not carry an internal team name, a session id or an
# AI attribution — neither in its message nor in a line it adds.
#
# The list is the PUBLIC_DENYLIST secret (one extended regex, case-insensitive), not a file here:
# a file listing the names would publish them. The same list guards pushes through a local
# pre-push hook; this step catches a clone that has no hook.
#
# Only NEW commits are read (BASE..HEAD). Older history is not this step's question.
# Without the secret (a pull request from a fork) the step REFUSES: «not checked» is not «clean».
# Nothing matched is printed, only commit ids and counts, so this log repeats nothing.
set -euo pipefail

if [ -z "${DENYLIST:-}" ]; then
  echo "::error::PUBLIC_DENYLIST is not available to this run, so new commits were NOT checked. A maintainer re-runs it from a branch of this repository."
  exit 1
fi

# The list must be able to say no before its silence means anything. The planted lines are put
# together at run time, so that this file itself does not trip the check it holds.
for planted in "Executed""-by: someone-1" "Co-Authored""-By: Claude <noreply@example.com>"; do
  if ! printf '%s\n' "$planted" | grep -qiE -- "$DENYLIST"; then
    echo "::error::PUBLIC_DENYLIST does not match a planted attribution line. It cannot refuse."
    exit 1
  fi
done

: "${BASE:?BASE is required}" "${HEAD:?HEAD is required}"
if [ "$BASE" = "0000000000000000000000000000000000000000" ] || ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
  echo "::error::the base $BASE of this run is not a commit here, so the new commits cannot be told apart. Not checked."
  exit 1
fi
from=$(git merge-base "$BASE" "$HEAD")

bad=0
n=0
for c in $(git rev-list "$from..$HEAD"); do
  n=$((n + 1))
  if git log -1 --format=%B "$c" | grep -qiE -- "$DENYLIST"; then
    echo "::error::commit $c — its message names the team or carries an AI attribution"
    bad=1
  fi
  hits=$(git show --format= --unified=0 "$c" | grep -E '^\+' | grep -vE '^\+\+\+ ' | grep -ciE -- "$DENYLIST" || true)
  if [ "$hits" -gt 0 ]; then
    echo "::error::commit $c — $hits added line(s) name the team or carry an AI attribution"
    bad=1
  fi
done
echo "new commits read: $n (from ${from:0:12} to ${HEAD:0:12})"

# A squash merge writes the commit on main from the pull request's TITLE and BODY, not from the
# commits read above. On a pull request both are read too. They arrive through the environment,
# never spliced into the script, so their text cannot run as code.
if [ "${PR_EVENT:-}" = "pull_request" ]; then
  if printf '%s\n' "${PR_TITLE:-}" | grep -qiE -- "$DENYLIST"; then
    echo "::error::the pull request TITLE names the team or carries an AI attribution — a squash merge would put it on main"
    bad=1
  fi
  if printf '%s\n' "${PR_BODY:-}" | grep -qiE -- "$DENYLIST"; then
    echo "::error::the pull request BODY names the team or carries an AI attribution — a squash merge would put it on main"
    bad=1
  fi
  echo "pull request title and body read"
fi
exit $bad
