#!/usr/bin/env bash
# Shared ship owns review, local CI and merge; deployment follows that merge.
set -euo pipefail
common="$(git rev-parse --path-format=absolute --git-common-dir)"
[[ "$common" == */.git ]] || {
  echo 'Canonical repository location required' >&2
  exit 2
}
canonical="${common%/.git}"
root="${AGENT_TOOLS_ROOT:-}"
env_file="${XDG_CONFIG_HOME:-$HOME/.config}/agent-tools/env"
# The per-user agent-tools env file only lives in the invoking user's config directory (path decided at
# run time, not in this repository), so there is nothing for shellcheck to follow (SC1090).
# shellcheck source=/dev/null
if [[ -f "$env_file" && ! -L "$env_file" ]]; then . "$env_file"; fi
root="${root:-${AGENT_TOOLS_ROOT:-}}"
[[ -n "$root" && -x "$root/ci/ship/ship.sh" ]] || {
  echo 'Shared gh ship unavailable' >&2
  exit 127
}
shared="$root/ci/ship/ship.sh"
# This repo-only option changes post-merge deployment, never the shared ship gates.
shared_args=("$shared")
hosted_deploy_only=false
for argument in "$@"; do
  if [[ "$argument" == --hosted-deploy-only ]]; then
    hosted_deploy_only=true
  else
    shared_args+=("$argument")
  fi
done
set -- "${shared_args[@]}"
shift # The command sentinel keeps the array nonempty under Bash 3.2 nounset.
pr="${1:-}"
if [[ "$hosted_deploy_only" == true && ! "$pr" =~ ^[0-9]+$ ]]; then
  echo '--hosted-deploy-only requires a PR number before shared ship options' >&2
  exit 2
fi
[[ "$pr" =~ ^[0-9]+$ ]] || exec "$shared" "$@"
for argument in "$@"; do
  [[ "$argument" != --dry-run ]] || exec "$shared" "$@"
done
name="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
previous=""
for argument in "$@"; do
  if [[ "$previous" == --repo && "$argument" != "$name" ]]; then
    echo 'Repository override differs from local deployment repository' >&2
    exit 2
  fi
  if [[ "$argument" == --repo=* && "${argument#--repo=}" != "$name" ]]; then
    echo 'Repository override differs from local deployment repository' >&2
    exit 2
  fi
  previous="$argument"
done
# Stage QA must be green for the exact PR head before the shared ship may merge (#840). The gate that
# runs is origin/main's copy, never the PR checkout's: a PR could otherwise edit its own gate. Until the
# script exists on main (bootstrap) there is nothing to run, and the notice says so.
git -C "$canonical" fetch -q origin main 2>/dev/null || true
gate="$(mktemp)"
gate_rc=0
if git -C "$canonical" show origin/main:scripts/stage-qa-gate.py >"$gate" 2>/dev/null; then
  (cd "$(git rev-parse --show-toplevel)" && python3 -B "$gate" --repo "$name" --pr "$pr") || gate_rc=$?
else
  echo 'stage-qa gate: scripts/stage-qa-gate.py is not on origin/main yet (bootstrap); Stage QA is NOT enforced for this ship.' >&2
fi
rm -f "$gate"
((gate_rc == 0)) || exit "$gate_rc"
after_merge() {
  "$shared" "$@"
  cd "$canonical"
  sha="$(gh pr view "$pr" --repo "$name" --json mergeCommit --jq '.mergeCommit.oid // empty')"
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || {
    echo 'Merged PR has no full SHA' >&2
    return 1
  }
  # Fetch the exact merged script even if shared ship removed the starting worktree.
  git fetch origin main
  temp="$(mktemp -d)"
  trap 'rm -rf "$temp"' EXIT
  git show "$sha:scripts/post-ship-deploy.py" >"$temp/post-ship-deploy.py"
  deploy_args=(--repo "$canonical" --pr "$pr" --sha "$sha")
  if [[ "$hosted_deploy_only" == true ]]; then
    deploy_args+=(--hosted-deploy-only)
  fi
  python3 -B "$temp/post-ship-deploy.py" "${deploy_args[@]}"
}
after_merge "$@"
