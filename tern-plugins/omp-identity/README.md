# Tern Plugin: `omp-identity`

Displays each OMP pane's repository, branch, issue/PR number, and orchestrator relationship (`★ ORCH`, `↳ ORCH`, or solo) directly in Tern's chrome — without ever exposing worktree paths.

Pairs with the [`omp-identity`](../../plugins/omp-identity/README.md) OMP plugin.

## What it shows

- **Tab titles (`tern.chrome.tab_title`)**: `★ <repo> · <branch> · ORCH`, `↳ <repo> · #<num> · <branch>`, or `<repo> · #<num> · <branch>` (respects user-renamed tabs and leaves non-OMP tabs untouched).
- **Focused pane status segments (`tern.chrome.status`)**: `[<repo>]`, `[#<num>]`, and `[★ ORCH · N/M WIP]` or `[↳ ORCH · bounded ↗]` (clicking a bound segment focuses the parent orchestrator pane; shows `↳ ORCH offline` in error tone when the parent is gone).
- **Overview widget (`tern.chrome.widget` → `omp-identity/orchestrators`)**: footer bar button with a clickable popover card grouping active orchestrators, their bound panes, orphan bound panes, and standalone OMP sessions, with a **Focus** action on every row.

## Install

From GitHub:

```bash
tern plugin install github.com/Roxabi/roxabi-plugins/tern-plugins/omp-identity
```

From a local checkout (development):

```bash
tern plugin link ./tern-plugins/omp-identity
```

Verify loading:

```bash
tern plugin list
```

Status segments appear automatically when `{ "id": "status" }` is in Tern's `settings.json` `widgets` list. To also place the overview popover button in the footer bar, open the Tern palette › **Edit widgets…** and add `omp-identity/orchestrators` (or add `{ "id": "omp-identity/orchestrators" }` to `widgets` in `~/.config/tern/settings.json`).

## Local state contract

Reads read-only JSON files (capped at 16 KiB per file, symlinks rejected by `tern.fs.read` bounds) from:

- `${OMP_IDENTITY_DIR}`, else `${XDG_RUNTIME_DIR}/omp-panes/<paneId>.json`, else per-user `${TMPDIR:-/tmp}/omp-panes-<user>/<paneId>.json`
- `${OMP_ORCHESTRATORS_REGISTRY}` or `${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/omp-orchestrators.json` (JSON array with `tern_pane`/`slug`/`repo`/`pid`/`wip_limit`, optional fallback for live orchestrators)
