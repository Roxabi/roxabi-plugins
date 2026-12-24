# Tern Plugin: `omp-identity`

Displays each OMP pane's repository, branch, issue/PR number, and orchestrator relationship (`★ ORCH`, `↳ ORCH`, or solo) directly in Tern's chrome — without ever exposing worktree paths.

Pairs with the [`omp-identity`](../../plugins/omp-identity/README.md) OMP plugin.

## What it shows

- **Tab titles (`tern.chrome.tab_title`)**: tabs containing an orchestrator stay anchored on the orchestrator and show the open block count and live badges (`N (⚠ X⚡ Y? Z✓)`), appended as a suffix on user-named tabs too (WIP limit is intentionally omitted from tab titles); overflow tabs holding bound blocks show their child count and badges; user-named standalone tabs stay untouched.
- **Focused pane status segments (`tern.chrome.status`)**: `[<repo>]`, `[#<num>]`, `[★ ORCH · N/M WIP]` (plus `(K done)`, `⚠ decision(s)` when waiting on operator input or review-loop arbitration, and a clickable `Voir les N workers` while the orchestrator's tab has no **Workers** block), or `[↳ ORCH · bounded]` (clicking a bound segment focuses the parent orchestrator pane; shows `↳ ORCH offline` in error tone when the parent is gone).
- **Workers block (`omp-identity.workers`)**: a plain selector beside the orchestrator, listing its workers in launch order (name, ticket, block title, state). Only the worker shown under it is highlighted. See [The Workers block](#the-workers-block).
- **Overview widget (`tern.chrome.widget` → `omp-identity/orchestrators`)**: the footer retains live counters and warning alerts for deduplicated operator decisions and orchestrators waiting for input. Hover for a compact summary of operator decisions, urgent session links, history when available, and a shortcut to the full panel. The preview has at most 32 rows; delegated and automatic decisions are not listed there. Hover links follow Tern's configured link modifier.
- **Live panel**: click the widget or choose **OMP Orchestrators** in the command palette. Search locally by project, branch, ticket, subject or decision, or use **Attention requise**. Orchestrators and their bound panes are grouped by urgency and activity, followed by orphan and solo sessions; collapse individual orchestrators or all, and fold solo sessions. Single-click a pane to navigate; the active pane is marked. Delegated and automatic decisions have folded sections; open a decision for its available **Orchestrateur** and **Bloc** actions. The full panel includes live panes and decisions beyond the hover limit.
- **Decisions and history**: decisions are deduplicated by binding, not reference alone. Operator decisions raise attention; delegated and autonomous ones do not. Closed autonomous cards open read-only. When a capable session is available, **Historique** opens the complete history; otherwise the action is unavailable. Unlisted operator proposals and pending numbering are reported in the summary.
- **Navigation safety**: decision actions are offered only for verified live holders, never inferred from a PR or repository; ambiguous targets are hidden. Render-bound tokens include session identity and live holders. Before opening a decision and again before focusing its pane, the plugin re-reads and verifies the token and identity; stale actions are refused. History likewise uses the requester's identity. Opening requests a dossier or history, not authorization: the plugin never types into a pane, answers a decision or bypasses its confirmation.
- **Quiet supervised completions**: a successful supervised worker turn clears its own completion alert. So does a review-only wake of an orchestrator: the completion is verified against a fresh pane read (same process and session, `quietReview` marker) AND the pane going idle, in either order; any other state change (working, waiting, failed, closed) or a newer completion cancels it. Decisions pending on other PRs do not make a technical wake loud. User prompts, failures, input waits and standalone sessions still alert.

## The Workers block

Workers stay hidden, parked or in a background tab; the block shows one of them at a time beside its orchestrator.

- **Pick a worker** with a click, or with ↑ and ↓ while the block is active: it trades places with the shown one, which keeps running where the picked one was. Same block, same process. With no worker shown, the picked one opens under the selector.
- **Go to the shown worker** with Enter or a second click.
- **Blocs isolés** lists OMP blocks without a live orchestrator, parked ones included. A click goes to their tab without moving them; a parked one opens in its own tab.
- **From elsewhere**: the orchestrator panel and a decision's **Bloc** button bring a parked worker under its selector. Without a selector, it opens in its own tab.
- **Opening**: the block opens by itself the first time an orchestrator with a worker is on screen, once per orchestrator session, without taking focus. Closing it keeps it closed, across window restarts too, until Tern's daemon restarts or the plugin reloads. Reopen it with **Show workers beside their orchestrator** in the command palette, or the status segment.
- **Limits**: the block follows the orchestrator of its tab, so with two orchestrators in one tab it lists none.
- **Safety**: every move re-reads the pane records and checks the orchestrator, the worker that arrives and the one that leaves; a stale row does nothing and the list returns to the worker really shown.

The window half (`window.luau`) computes the rows and moves blocks. The host half (`host.luau`) keeps the latest rows and remembers which selectors already opened. On a pick it opens `tern-omp-identity://pick/<ticket>`, which only wakes the clicked window: that half asks for the pick under this ticket, handed over once, and verifies it. A forged or replayed link does nothing. `workers.luau` draws the block.

## Opening a decision or the history

Opening is a request, never an authorization. `sh reader.sh --open DIR PANE PID PROCSTART OPENTOKEN D### BINDING` or `sh reader.sh --open DIR PANE PID PROCSTART OPENTOKEN history` (fixed argv; digits, 32 lowercase-hex tokens, `D###`/`history`) re-validates the private pane directory, that the pane's identity is live, and that its JSON record carries `OPENTOKEN`. It then creates an empty `0600` file `<pane>-<pid>-<procStart>.open-<OPENTOKEN>-D001-<BINDING>` (or `.open-<OPENTOKEN>-history`) next to that record, without following symlinks or overwriting. The OMP extension consumes it on its next sync.

Pane records may carry `openToken` (32 lowercase hex, listener-capable session) and `quietReview?: true` (review-only wake), `decisions: [{ binding, reference, project, delegated, responder?, pr, goal, at }]` (`at` in milliseconds; `responder` is `coordinator` or `independent` on closed autonomous cards, which are always `delegated`). Invalid entries, including an unknown `responder`, are ignored.

## Tests

`sh tests/run-window-tests.sh` runs `tests/window.luau` in a throwaway headless `tern serve` through Carly's Luau tool (needs the installed `tern` and `python3`; installs nothing). `sh tests/reader-open.sh` checks the request file creation.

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
