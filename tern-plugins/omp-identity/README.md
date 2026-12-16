# Tern Plugin: `omp-identity`

Displays each OMP pane's repository, branch, issue/PR number, and orchestrator relationship (`★ ORCH`, `↳ ORCH`, or solo) directly in Tern's chrome — without ever exposing worktree paths.

Pairs with the [`omp-identity`](../../plugins/omp-identity/README.md) OMP plugin.

## What it shows

- **Tab titles (`tern.chrome.tab_title`)**: `★ <repo> · <branch> · ORCH`, `↳ <repo> · #<num> · <branch>`, or `<repo> · #<num> · <branch>` (respects user-renamed tabs and leaves non-OMP tabs untouched).
- **Focused pane status segments (`tern.chrome.status`)**: `[<repo>]`, `[#<num>]`, and `[★ ORCH · N/M WIP]` (plus `(K done)` when open blocks are marked `done`, recomputed live from open Tern panes and bound children) or `[↳ ORCH · bounded ↗]` (clicking a bound segment focuses the parent orchestrator pane; shows `↳ ORCH offline` in error tone when the parent is gone).
- **Overview widget (`tern.chrome.widget` → `omp-identity/orchestrators`)**: footer bar button with a clickable popover card grouping active orchestrators, their bound panes (with live `working`/`waiting`/`idle`/`done` status), orphan bound panes, and standalone OMP sessions, with a **Focus** action on every row. Reader polls coalesce single-flight while window events refresh chrome synchronously.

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

The OMP extension writes pane records to the first configured location:

1. `OMP_IDENTITY_DIR`
2. `$XDG_RUNTIME_DIR/omp-panes`
3. `$XDG_STATE_HOME/omp-identity/panes`
4. `$HOME/.local/state/omp-identity/panes`

If none is configured, pane caching is disabled. The directory must be owned by the current user, private (mode `0700`), and not a symlink. The reader validates it in an asynchronous subprocess and reads relative to that validated directory. Each bounded record is named `<pane>-<pid>-<procStart>.json`; its pane, PID and Linux process-start time must match the filename and the running process. Records also carry `sessionId`, `role` and `updatedAt`; bound records include their orchestrator's PID, pane, process-start time, session ID and liveness. Focus on the parent requires an exact live identity match. Linux `/proc`, `sh`, `stat`, `id`, `head` and `tr` are required for these checks; failure disables the affected display rather than trusting stale state.

The optional registry is `OMP_ORCHESTRATORS_REGISTRY`, otherwise `${XDG_RUNTIME_DIR:-/tmp}/omp-orchestrators.json`. It is a JSON array with `tern_pane`, `slug` or `repo`, `pid`, and optionally `proc_start` and `wip_limit`. Registry-only rows require a currently running process and a live Tern agent; paths are not displayed. The registry cannot establish a parent session identity, so it alone does not enable parent Focus.
