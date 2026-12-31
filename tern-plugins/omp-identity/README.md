# Tern Plugin: `omp-identity`

Displays each OMP pane's repository, branch, issue/PR number, and orchestrator relationship (`★ ORCH`, `↳ ORCH`, or solo) directly in Tern's chrome — without ever exposing worktree paths.

Pairs with the [`omp-identity`](../../plugins/omp-identity/README.md) OMP plugin.

## What it shows

- **Tab titles (`tern.chrome.tab_title`)**: tabs containing an orchestrator stay anchored on the orchestrator and show the open block count and live badges (`N (⚠ X⚡ Y? Z✓ ⇄K)`), appended as a suffix on user-named tabs too (WIP limit is intentionally omitted from tab titles); overflow tabs holding bound blocks show their child count and badges; user-named standalone tabs stay untouched.
- **Focused pane status segments (`tern.chrome.status`)**: `[<repo>]`, `[#<num>]`, `[★ ORCH · N/M WIP]` (plus `(K done)`, `⚠ decision(s)` when waiting on operator input or review-loop arbitration, and clickable `⇄K off-tab` to gather displaced children), or `[↳ ORCH · bounded]` (clicking a bound segment focuses the parent orchestrator pane; shows `↳ ORCH offline` in error tone when the parent is gone).
- **Overview widget (`tern.chrome.widget` → `omp-identity/orchestrators`)**: the footer retains live counters and warning alerts for deduplicated operator decisions and orchestrators waiting for input. Hover for a compact summary of operator decisions, urgent session links, history when available, and a shortcut to the full panel. The preview has at most 32 rows; delegated and automatic decisions are not listed there. Hover links follow Tern's configured link modifier.
- **Live panel**: click the widget or choose **OMP Orchestrators** in the command palette. Search locally by project, branch, ticket, subject or decision, or use **Attention requise**. Orchestrators and their bound panes are grouped by urgency and activity, followed by orphan and solo sessions; collapse individual orchestrators or all, and fold solo sessions. Single-click a pane to navigate; the active pane is marked. **Gather** is separate and brings off-tab children back to the orchestrator tab. Delegated and automatic decisions have folded sections; open a decision for its available **Orchestrateur** and **Bloc** actions. The full panel includes live panes and decisions beyond the hover limit.
- **Decisions and history**: decisions are deduplicated by binding, not reference alone. Operator decisions raise attention; delegated and autonomous ones do not. Closed autonomous cards open read-only. When a capable session is available, **Historique** opens the complete history; otherwise the action is unavailable. Unlisted operator proposals and pending numbering are reported in the summary.
- **Navigation safety**: decision actions are offered only for verified live holders, never inferred from a PR or repository; ambiguous targets are hidden. Render-bound tokens include session identity and live holders. Before opening a decision and again before focusing its pane, the plugin re-reads and verifies the token and identity; stale actions are refused. History likewise uses the requester's identity. Opening requests a dossier or history, not authorization: the plugin never types into a pane, answers a decision or bypasses its confirmation.
- **Quiet supervised completions**: a successful supervised worker turn clears its own completion alert. So does a review-only wake of an orchestrator: the completion is verified against a fresh pane read (same process and session, `quietReview` marker) AND the pane going idle, in either order; any other state change (working, waiting, failed, closed) or a newer completion cancels it. Decisions pending on other PRs do not make a technical wake loud. User prompts, failures, input waits and standalone sessions still alert.

## Repository board

The **Dépôts** block crosses the sessions above with GitHub. It writes nothing. **Dépôts** in the live panel goes to the block already open in this window, in any Tern session, or opens it as the first tab. **New Dépôts** in the command palette always opens another one.

- **Table (first screen)**: every repository with a live OMP session. Those with issues in progress come first, then idle orchestrated ones, then the rest. Each row shows whether an orchestrator is live, the issues in progress with or without a pull request, open pull requests no session holds, issues that can start now, and open issues.
- **One repository**: click a row. The other repositories stay in a list on the left; `Escape` or **Tous les dépôts** goes back. The right side shows open issues **Par epic** or in **Colonnes**, filterable by epic; the choice is remembered.
- **Steps**: `Étape 1` can start now, `Étape 2` waits for a step 1 issue, and so on. They come from GitHub's **blocked by** links, across repositories. Waiting for an epic means waiting for its last open sub-issue. Dependency loops are named, not ordered. An epic without sub-issues and an `XL` issue are marked **À découper**, never **Lançable**.
- **Clicks**: work in progress opens its block when that session is in this window; other rows open on GitHub.

A session is on the issue its record names, otherwise on the one its pull request closes, otherwise on an open issue its branch is named after (`feat/12-login`, or `feat/login-12-20260101` with its launch date) or its subject ends with (`APP-12`). A pull request belongs to the open issues it closes, or to the one its branch is named after. Dependabot, Renovate and release pull requests are ignored unless they close an open issue. Epics are recognised by the `epic` issue type, an `epic` or `type: epic` label, or their sub-issues; size and priority by `size:M` and `P1-high` or `priority: high`.

Requires `git` and an authenticated `gh` on the host that runs the sessions; only that host's sessions are listed. Sessions refresh every 5 seconds. GitHub is read every 10 minutes, on opening a repository if its data is older than a minute, and on **Actualiser**: one GraphQL request per 100 open issues or pull requests, plus one per 40 issues those lists do not hold, and nothing once the last block is closed. A failed read is shown and leaves the previous answer in place; failed session reads are retried every 30 seconds.

## Remote sessions

Install and enable this Tern plugin on **both** the desktop and each remote host. Place the widget on the desktop. Run the OMP extension and `omp-oversight` or `omp-review-loop` where OMP runs. Use Tern's **Switch host** to choose whose sessions, decisions and history to show. A plain SSH shell is not an attached Tern host.

Requires Tern's plugin messages (`cx.hosts:send`, tested on Tern 1.0.4). The host reads its own live OMP records and verifies requests to open an exact card or history. It never accepts a path or command from the window. The desktop matches sessions by the ID in the OMP session filename reported by Tern; missing or ambiguous matches and registry-only entries are omitted remotely. Switching hosts discards outstanding replies. A disconnected host does not fall back to local decisions.

## Opening a decision or the history

Opening is a request, never an authorization. `sh reader.sh --open DIR PANE PID PROCSTART OPENTOKEN REFERENCE BINDING` or `sh reader.sh --open DIR PANE PID PROCSTART OPENTOKEN history` (fixed argv; digits, 32 lowercase-hex tokens; a reference is `D001` from omp-review-loop or `R001` from omp-oversight) re-validates the private pane directory, that the pane's identity is live, and that its JSON record carries `OPENTOKEN`. It then creates an empty `0600` file `<pane>-<pid>-<procStart>.open-<OPENTOKEN>-D001-<BINDING>` (or `.open-<OPENTOKEN>-history`) next to that record, without following symlinks or overwriting. The OMP extension consumes it on its next sync.

Pane records may carry `openToken` (32 lowercase hex, listener-capable session) and `quietReview?: true` (review-only wake), `decisions: [{ binding, reference, project, delegated, responder?, pr, goal, at }]` (`at` in milliseconds; `responder` is `coordinator` or `independent` on closed autonomous cards, which are always `delegated`). Invalid entries, including an unknown `responder`, are ignored.

## Tests

`sh tests/run-window-tests.sh` runs `tests/host.luau`, `tests/board.luau` and `tests/window.luau` in a throwaway headless `tern serve` through Carly's Luau tool (needs the installed `tern` and `python3`; installs nothing). `sh tests/reader-open.sh` checks the request file creation.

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
