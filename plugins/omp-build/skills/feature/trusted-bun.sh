#!/usr/bin/env bash
# Keep the target cwd while selecting only the installed Bun startup configuration.
set -Eeuo pipefail
SCRIPT_SOURCE="${BASH_SOURCE[0]}"
if [[ "$SCRIPT_SOURCE" == */* ]]; then SCRIPT_DIR="${SCRIPT_SOURCE%/*}"; else SCRIPT_DIR=.; fi
SCRIPT_DIR="$(cd -P -- "$SCRIPT_DIR" && pwd -P)"
bun_args=(--config="$SCRIPT_DIR/trusted-bunfig.toml" --tsconfig-override="$SCRIPT_DIR/trusted-tsconfig.json" --no-env-file "$@")
if [[ $# -ge 2 && $1 -ef "$SCRIPT_DIR/feature-cli.ts" && $2 == push ]] &&
   [[ -f "${XDG_CONFIG_HOME:-$HOME/.config}/omp/omp-heavy.enabled" ]]; then
  runner="$HOME/.local/bin/omp-heavy"
  if [[ ! -f "$runner" || ! -x "$runner" ]]; then
    printf 'omp-build: local validation slot enabled, but %s is not executable\n' "$runner" >&2
    exit 1
  fi
  export OMP_BUILD_HEAVY_PUSH=1
  exec "$runner" bun "${bun_args[@]}"
fi
exec bun "${bun_args[@]}"
