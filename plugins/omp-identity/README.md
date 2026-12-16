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
| `XDG_RUNTIME_DIR`, `TMPDIR` | Private runtime directory (`$XDG_RUNTIME_DIR/omp-panes`, else per-user `${TMPDIR:-/tmp}/omp-panes-<user>` with owner-only `0700` verification). |
| `OMP_REVIEW_LOOP_DIR` | Override the read-only review journal directory. |
| `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION` | Parent process and session for a bound pane. |
| `OMP_DISPATCH_ORCH_PANE`, `OMP_DISPATCH_SUBJECT`, `OMP_DISPATCH_RUN` | Dispatch metadata. |
| `OMP_REVIEW_BUDGET` | Binding budget (`strict` or `bounded`). |

## Pane state

The default cache is `omp-panes` in the runtime directory. Each `<pane>.json` is atomically replaced, private to the user, and removed on shutdown only by its owner. Stale process records are pruned on startup. The version 1 JSON object includes `schema`, `pane`, `pid`, `procStart`, `sessionId`, `repo`, `repoKey`, `branch`, `issue`, `pr`, `role`, `orchestratorPid`, `orchestratorPane`, `orchestratorAlive`, `budget`, `subject`, `wipActive`, `wipLimit` and `updatedAt`; unavailable fields may be omitted. `repoKey` identifies the common Git directory for correlation and is never displayed. The orchestrator registry and review journal are read-only.
