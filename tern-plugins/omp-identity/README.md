# Tern Plugin: `omp-identity`

Displays each OMP pane's repository, branch, issue/PR number, and orchestrator relationship (`★ ORCH`, `↳ ORCH`, or solo) directly in Tern's chrome — without ever exposing worktree paths.

Pairs with the [`omp-identity`](../../plugins/omp-identity/README.md) OMP plugin.

## What it shows

- **Tab titles (`tern.chrome.tab_title`)**: tabs containing an orchestrator stay anchored on the orchestrator and show the open block count and live badges (`N (⚠ X⚡ Y? Z✓ ⇄K)`), appended as a suffix on user-named tabs too (WIP limit is intentionally omitted from tab titles); overflow tabs holding bound blocks show their child count and badges; user-named standalone tabs stay untouched.
- **Focused pane status segments (`tern.chrome.status`)**: `[<repo>]`, `[#<num>]`, `[★ ORCH · N/M WIP]` (plus `(K done)`, `⚠ decision(s)` when waiting on operator input or review-loop arbitration, and clickable `⇄K off-tab` to gather displaced children), or `[↳ ORCH · bounded]` (clicking a bound segment focuses the parent orchestrator pane; shows `↳ ORCH offline` in error tone when the parent is gone).
- **Overview widget (`tern.chrome.widget` → `omp-identity/orchestrators`)**: footer bar button (highlighting pending operator decisions in warning tone) with a clickable popover card grouping active orchestrators, their bound panes (`working`/`waiting`/`idle`/`done`, `other tab`), orphan bound panes, and standalone OMP sessions. Every row carries a clickable `tern-omp-identity://focus/<pane>` link (`tern.route.link`) plus a **Focus** button; orchestrators with children in other tabs expose **Gather (N)** (and command palette `Gather bound blocks into orchestrator tab`) to pull them back and equalize splits.
- **Render-bound decision buttons**: each decision button id embeds a token of the target chosen at render time (session identity incl. `sessionId`/`openToken`, the bound parent for **Orchestrateur**, and every live holder of the card); **Historique** embeds its requester's identity. **Voir la décision** re-reads the pane JSON and verifies the full rendered token BEFORE queueing the `--open` request, and again before the focus that follows it. A click whose recomputed token differs (holder relinquished, another verified holder appeared, session switched) is refused, and focus after the action is verified again against a fresh pane read (same session, card still held, same token). `unnumberedDecisions` shows `Numérotation en attente · /review-loop inbox` in the history row (never summed).
- **Decision groups**: the first **Décisions** row summarises `N à trancher · N déléguée(s) en cours · N automatique(s)` (`dont N non listées` counts operator proposals beyond the listed cards (numbered past the card cap, or not numbered yet; `unnumberedDecisions` also covers delegated proposals, so it is never used to label them), and `· numérotation en attente` appears whenever a pane reports unnumbered proposals; `Aucune à trancher` when only delegated or automatic cards exist; `Aucune décision à trancher` when none is reported) and always carries **Historique** for the complete history. Rows are ordered **À trancher** (warning tone), **Déléguée** (accent), then **Auto · coordinateur / indépendant** (muted, most recent first, `responder` of the closed card). Only À trancher raises warning tone; delegated and automatic cards never add to badges, counts or footer attention. A binding reported closed by any live holder is shown as automatic, even if another record is stale. Automatic cards keep the same **Voir la décision**/**Orchestrateur**/**Ouvrir le bloc** buttons and routing; they open the closed card read-only by `D###`, binding and open token, and the plugin never submits anything.
- **Decision center (same widget card)**: a first **Décisions** row with **Historique** (always shown, even with nothing pending), then one row per decision card, keyed by its `binding` (registry + exact proposal; two registries may each have a `D001`) and deduplicated across every live pane record that reports it. Each row shows the card's own project, PR, subject, **Déléguée** when delegated, age, and the buttons **Voir la décision**, **Orchestrateur** and **Ouvrir le bloc**. Targets are only exact live holders of the card, never inferred from the PR number or repo: a unique holder, else the unique verified bound parent also holding it; overlapping claims hide the ambiguous actions. **Voir la décision** goes to a session-capable (`openToken`) orchestrator holder, else a capable block holder. **Historique** goes to the focused capable session, else a capable orchestrator, and is hidden without one. Beyond 12 decisions an overflow row points to Historique. Buttons re-resolve the binding and re-verify the exact pane identity at click time; stale rows do nothing. After a successful request the receiving pane is focused (identity re-verified) unless already focused. The plugin never types into or answers a pane.
- **Quiet supervised completions**: a successful supervised worker turn clears its own completion alert. So does a review-only wake of an orchestrator: the completion is verified against a fresh pane read (same process and session, `quietReview` marker) AND the pane going idle, in either order; any other state change (working, waiting, failed, closed) or a newer completion cancels it. Decisions pending on other PRs do not make a technical wake loud. User prompts, failures, input waits and standalone sessions still alert.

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
