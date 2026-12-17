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

When pending operator decisions have a global number in the read-only `decisions.sqlite` of `OMP_REVIEW_LOOP_DIR` (`decisions(number, journal, entry, at)`), the pane JSON adds an optional `decisions` array of at most 16 cards `{reference, pr, goal, at}`: `reference` is `D001`… (at least 3 digits, no hyphen), `goal` is single-line text of at most 80 characters and 240 bytes, `at` is milliseconds. Cards carry no path or note, and unnumbered decisions get none. This never grants authority.

Tern asks this session to open a decision or the history by creating an empty regular file `<pane>-<pid>-<procStart>.open-D001` or `.open-history` in the same private pane directory. The owning interactive session (never a nested or headless process) consumes each such file once: it is unlinked, and only a regular, empty, single-link file owned by the current user, younger than 30 s, with the exact owner name, is dispatched as `pi.events.emit('omp-review-loop:open', { reference })` (`reference` is `D###` or `history`). Input is never executed. Without a listener, fresh requests wait until a listener registers or they expire, then a warning is shown. Shutdown and stale-owner pruning remove leftover request files.
