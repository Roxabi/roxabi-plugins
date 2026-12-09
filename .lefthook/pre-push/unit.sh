#!/usr/bin/env bash
# Pre-push gate: lefthook script, runs on every push (see lefthook.yml).
set -euo pipefail
# Hook Git variables target the real repository; git fixtures must not inherit them.
git_local_env=$(git rev-parse --local-env-vars)
# shellcheck disable=SC2086 # variable names, no spaces
unset $git_local_env
exec bunx vitest run --project unit
