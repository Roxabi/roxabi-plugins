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
| `OMP_REVIEW_LOOP_DIR` | Override the read-only journal directory of omp-review-loop. |
| `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION`, `OMP_REVIEW_COORDINATOR_INSTANCE` | Parent process, session and dispatch instance for a bound pane. |
| `OMP_DISPATCH_ORCH_PANE`, `OMP_DISPATCH_SUBJECT`, `OMP_DISPATCH_RUN` | Dispatch metadata. |
| `OMP_REVIEW_BUDGET` | Binding budget (`strict` or `bounded`). |

## Pane state

A bound session captures its parent's PID, process start and matching registry identity at its first main session start. A missing or mismatched parent remains offline; later registry claims cannot replace it.

The cache directory must be owned by the current user, have mode `0700`, and contain no symlink or `.` / `..` component in its path. Each `<pane>-<pid>-<procStart>.json` is atomically replaced without a shared lock; shutdown removes only that exact owner. Stale owners are pruned on startup using the filename's process identity, even when JSON is malformed. Publishing requires a numeric Linux process start time and interactive UI ownership: headless sessions (`hasUI === false`) and nested child `omp` processes inheriting `TERN_PANE` from a live owner (`OMP_IDENTITY_PANE_OWNER`) do not publish pane files. The version 1 JSON includes `schema`, `pane`, `pid`, `procStart`, `sessionId`, `repo`, `repoKey`, `branch`, `issue`, `pr`, `role`, `orchestratorPid`, `orchestratorPane`, `orchestratorProcStart`, `orchestratorSessionId`, `orchestratorAlive`, `budget`, `subject`, `dispatchState`, `wipActive`, `wipDone`, `wipPanes`, `wipDonePanes`, `wipLimit`, `pendingDecisions`, `pendingDecisionIds` and `updatedAt`; unavailable fields may be omitted. `repoKey` identifies the common Git directory and is never displayed. WIP aggregates open non-exited Tern panes across all claims owned by the orchestrator (surfacing `done`-marked open blocks separately via `wipDone` / `wipDonePanes`); closed and exited `--keep-open` panes do not count. The read-only orchestrator registry defaults to `$XDG_RUNTIME_DIR/omp-orchestrators.json`, or `/tmp/omp-orchestrators.json` without a runtime directory. The review journal is also read-only.

Orchestrators refresh the list of open Tern panes in the background. Only one inspection runs at a time per OMP process. The status line omits WIP until the first valid reply and keeps using the last valid pane list through errors or timeouts. A valid empty list clears the count.

## Review plugin of the session

The pull request, the decision cards and their opening come from the review plugin that is active in the session: [omp-oversight](../omp-oversight/README.md) when it listens, [omp-review-loop](../omp-review-loop/README.md) otherwise. They never run together. Without either, it reads the journals of omp-review-loop itself, and nothing can be opened.

### With omp-oversight

omp-oversight answers everything through the two channels described below, named `omp-oversight:projection` and `omp-oversight:open`. omp-identity never reads its journals.

- **Pull request.** The last one that the session follows in the repository of its directory, until the session leaves the approved commit. The request carries `head: { repo, sha }`, the reply `pr`.
- **Cards.** The decisions that wait for the operator, with a reference such as `R001`. An orchestrator shows those of every repository it holds. Another session shows, in the repository of its directory, those that hold a pull request it follows, and those it took before any pull request. The decisions that it records in another clone are in the list of `/oversight` only.
- **Without a card.** A decision taken before any pull request is only counted. Tern shows it as not listed: open it with `/oversight`.
- **Opening.** The dialog and the wake of the agent are those of `/oversight R001`. `history` opens the list of waiting decisions. The emission also carries `ctx`, the context of the session.

No decision is delegated or confirmed autonomously there, and none lacks a number. The rest of this page describes omp-review-loop.

## Decision cards and opening from Tern

Proposals that have a global number in the read-only `decisions.sqlite` of `OMP_REVIEW_LOOP_DIR` (`decisions(number, journal, entry, at)`) are listed in the pane JSON as an optional `decisions` array of at most 16 cards, always in this order: pending proposals awaiting the operator, pending proposals held by a coordinator, then proposals already confirmed autonomously (newest first). A row only labels the journal entry with the same `journal`, `entry` and `at`, so a stale number never labels a recreated database. Card fields:

| Field | Meaning |
| --- | --- |
| `reference` | `D001`… (at least 3 digits, no hyphen) |
| `pr`, `at` | Pull request number; assignment time in milliseconds |
| `goal` | Single-line text, at most 80 characters and 240 bytes |
| `project` | Repository name, never a path |
| `delegated` | `true` while a coordinator holds the proposal, and on every confirmed autonomous card |
| `responder` | Optional, `coordinator` or `independent`: who confirmed the proposal. Present only on a closed autonomous card, which always has `delegated: true` |
| `binding` | First 32 hex of `sha256("<journal path>:<entry>:<at>")` |

Cards never carry paths or notes and never grant authority. With the live projection, `pendingDecisions` and `pendingDecisionIds` count only proposals whose authority is the operator: coordinator-held and autonomously confirmed ones are not counted, and a revoked, offline, unreachable or foreign grant counts again. Without the review-loop listener, every unanswered latest proposal counts for the operator, including in-tier plans the owner may apply without an answer, and nothing is marked delegated; coordinator-held labeling and stale-grant handling come only from the live projection. A closed autonomous card is read-only: opening it by reference and binding shows the closed record, and the proposal is never answerable from it.

### Live projection

When omp-review-loop is active in the same session, omp-identity asks it for the cards instead of re-reading journals itself, so authority (delegation, autonomy epochs, stale grants) follows the review loop exactly. The exchange is a synchronous, read-only request on `pi.events` channel `omp-review-loop:projection`: the asker emits `{ version: 1, repos: [{ repo, project }], tree?, sessionId?, result? }` and the listener sets `result` to `{ version: 1, ids, cards, missing }` before `emit` returns. The reply is revalidated field by field (reference, binding, bounded goal, project name without path, `responder` only with `delegated: true`), reordered into the three groups, deduplicated and capped. Nothing is written or granted through this channel.

Without a listener (identity alone, an older or disabled review loop) or when the reply is missing or invalid, identity falls back to its own read-only journal scan. Identity-only mode lists every unanswered latest proposal, including in-tier plans the owner may apply without an answer, until a recorded answer, a newer head of the same PR or a linked PR that records applying it; a parallel prerequisite closes nothing. It marks none delegated and has no autonomous cards. The live projection is unchanged: coordinator-held labeling and stale-grant handling come only from it.

`openToken` (32 hex, a hash of session ID, pane, PID and process start) is published only while `pi.events.hasListeners('omp-review-loop:open')` is true, and changes on every session switch. Tern asks to open something by creating an empty regular file in the same private pane directory: `<pane>-<pid>-<procStart>.open-<openToken>-D001-<binding>` or `.open-<openToken>-history`. The owning interactive session (never a nested or headless one) unlinks every such file for its exact owner on each sync. It dispatches only a regular, empty, single-link file owned by the current user and younger than 30 s whose token equals the published one, and for a decision whose reference and binding match a published card. The dispatch is `pi.events.emit('omp-review-loop:open', { reference, binding })` or `{ reference: 'history' }`. Everything else (wrong session or token, unknown card, malformed name) is discarded. Input is never executed. Requests made while no listener is active are discarded with a warning. Starting or switching a session removes earlier requests, and shutdown and stale-owner pruning remove leftovers.

### Unnumbered proposals

`unnumberedDecisions` (integer, omitted at 0) counts every pending proposal, coordinator-held included (never a confirmed autonomous one), that has no usable number in `decisions.sqlite` (missing registry or table, interrupted allocation). It is independent of the card cap. With the live projection, `pendingDecisions` counts operator authority only; without a listener it counts those same unanswered proposals, including in-tier plans, none marked delegated. The count comes from the normal sync scan, with no extra read. While it is positive and `pi.events.hasListeners('omp-review-loop:reconcile')` is true (the `omp-review-loop:open` listener does not count), the session emits `pi.events.emit('omp-review-loop:reconcile', undefined)` at most once every 30 s. The listener allocates the missing numbers, and the next 3 s tick publishes the cards and clears the count.
