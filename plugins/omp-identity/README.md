# OMP Identity

Shows the repository, branch, issue or PR and session role in the OMP status line. The companion [Tern plugin](../../tern-plugins/omp-identity/) uses a private, per-pane cache to display the same identity in Tern.

## Install

```sh
omp plugin marketplace add Roxabi/roxabi-plugins
omp plugin install omp-identity@roxabi-marketplace
```

Run `/omp-identity` for the current identity. Set `OMP_IDENTITY=0` to disable the extension.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TERN_PANE` | Numeric Tern pane ID; absent outside Tern. |
| `OMP_IDENTITY_DIR` | Override the pane cache directory. |
| `OMP_ORCHESTRATORS_REGISTRY` | Override the read-only orchestrator registry. |
| `XDG_RUNTIME_DIR`, `XDG_STATE_HOME`, `HOME` | Cache fallback: `$XDG_RUNTIME_DIR/omp-panes`, then `$XDG_STATE_HOME/omp-identity/panes`, then `$HOME/.local/state/omp-identity/panes`. Without any, the cache is disabled; the OMP status remains available. |
| `OMP_REVIEW_LOOP_DIR` | Override the read-only review journal directory. |
| `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION`, `OMP_REVIEW_COORDINATOR_INSTANCE` | Parent process, session and dispatch instance for a bound pane. |
| `OMP_DISPATCH_ORCH_PANE`, `OMP_DISPATCH_SUBJECT`, `OMP_DISPATCH_RUN` | Dispatch metadata. |
| `OMP_REVIEW_BUDGET` | Binding budget (`strict` or `bounded`). |

## Pane state

A bound session captures its parent's PID, process start and matching registry identity at its first main session start. A missing or mismatched parent remains offline; later registry claims cannot replace it.

The cache directory must be owned by the current user, have mode `0700`, and contain no symlink or `.` / `..` component in its path. Each `<pane>-<pid>-<procStart>.json` is atomically replaced without a shared lock; shutdown removes only that exact owner. Stale owners are pruned on startup using the filename's process identity, even when JSON is malformed. Publishing requires a numeric Linux process start time and interactive UI ownership: headless sessions (`hasUI === false`) and nested child `omp` processes inheriting `TERN_PANE` from a live owner (`OMP_IDENTITY_PANE_OWNER`) do not publish pane files. The version 1 JSON includes `schema`, `pane`, `pid`, `procStart`, `sessionId`, `repo`, `repoKey`, `branch`, `issue`, `pr`, `role`, `orchestratorPid`, `orchestratorPane`, `orchestratorProcStart`, `orchestratorSessionId`, `orchestratorAlive`, `budget`, `subject`, `dispatchState`, `wipActive`, `wipDone`, `wipPanes`, `wipDonePanes`, `wipLimit`, `pendingDecisions`, `pendingDecisionIds` and `updatedAt`; unavailable fields may be omitted. `repoKey` identifies the common Git directory and is never displayed. WIP aggregates open non-exited Tern panes across all claims owned by the orchestrator (surfacing `done`-marked open blocks separately via `wipDone` / `wipDonePanes`); closed and exited `--keep-open` panes do not count. The read-only orchestrator registry defaults to `$XDG_RUNTIME_DIR/omp-orchestrators.json`, or `/tmp/omp-orchestrators.json` without a runtime directory. The review journal is also read-only.

## Decision cards and opening from Tern

Pending decision proposals that have a global number in the read-only `decisions.sqlite` of `OMP_REVIEW_LOOP_DIR` (`decisions(number, journal, entry, at)`) are listed in the pane JSON as an optional `decisions` array of at most 16 cards, operator-held first. A row only labels the journal entry with the same `journal`, `entry` and `at`, so a stale number never labels a recreated database. Card fields:

| Field | Meaning |
| --- | --- |
| `reference` | `D001`… (at least 3 digits, no hyphen) |
| `pr`, `at` | Pull request number; assignment time in milliseconds |
| `goal` | Single-line text, at most 80 characters and 240 bytes |
| `project` | Repository name, never a path |
| `delegated` | `true` while the coordinator holds the proposal |
| `binding` | First 32 hex of `sha256("<journal path>:<entry>:<at>")` |

Cards never carry paths or notes. Coordinator-held proposals appear as cards but are excluded from `pendingDecisions` and `pendingDecisionIds`, which keep counting operator decisions only. Cards never grant authority.

`openToken` (32 hex, a hash of session ID, pane, PID and process start) is published only while `pi.events.hasListeners('omp-review-loop:open')` is true, and changes on every session switch. Tern asks to open something by creating an empty regular file in the same private pane directory: `<pane>-<pid>-<procStart>.open-<openToken>-D001-<binding>` or `.open-<openToken>-history`. The owning interactive session (never a nested or headless one) unlinks every such file for its exact owner on each sync. It dispatches only a regular, empty, single-link file owned by the current user and younger than 30 s whose token equals the published one, and for a decision whose reference and binding match a published card. The dispatch is `pi.events.emit('omp-review-loop:open', { reference, binding })` or `{ reference: 'history' }`. Everything else (wrong session or token, unknown card, malformed name) is discarded. Input is never executed. Requests made while no listener is active are discarded with a warning. Starting or switching a session removes earlier requests, and shutdown and stale-owner pruning remove leftovers.

### Unnumbered proposals

`unnumberedDecisions` (integer, omitted at 0) counts every pending proposal, coordinator-held included, that has no usable number in `decisions.sqlite` (missing registry or table, interrupted allocation). It is independent of the card cap and of `pendingDecisions`, which keep counting operator decisions only. The count comes from the normal sync scan, with no extra read. While it is positive and `pi.events.hasListeners('omp-review-loop:reconcile')` is true (the `omp-review-loop:open` listener does not count), the session emits `pi.events.emit('omp-review-loop:reconcile', undefined)` at most once every 30 s. The listener allocates the missing numbers, and the next 3 s tick publishes the cards and clears the count.
