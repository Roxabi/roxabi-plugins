# omp-review-loop

Pause local corrections when a blocking finding returns, including on a replacement PR. This OMP-only plugin works without `/feature`, UW, issue credentials or a GitHub adapter. It does not publish reviews, approve a merge or change delivery rules.

## Use

Install with `omp plugin install omp-review-loop@roxabi-marketplace` from an updated catalog, or `omp plugin link ./plugins/omp-review-loop` from the checkout. Restart OMP. `/review-loop status` shows a short review summary. For an isolated run use `omp --no-extensions -e /absolute/path/to/omp-review-loop`. Set `OMP_REVIEW_LOOP=0` before starting OMP to disable its hooks and tools; this leaves history intact.

Open the reviewed Git worktree in OMP. The main agent uses the `review_loop` tool, **one action at a time**. The [procedure](skills/review-loop/SKILL.md) covers external and delegated reviews. A `reviewer` dispatch in a Git checkout requires an open review. For custom agents and external reviews, the owner starts the checkpoint explicitly; the plugin does not mine free-form conversations or infer approval from a finished job.

| State | Next action |
| --- | --- |
| `reviewing` | Review the pinned local commit. The owner submits one consolidated verdict after all required axes return. |
| `comparing` | The refusal is already durable. On error, fix the model availability or response issue, then use `retry` with the same review ID. |
| `diagnosis` | On recurrence or reaching the tier limit, the owner names the invariant and faulty assumption, then proposes a redesign, removal or split. |
| `operator` | The tool presents the reason and recommendation in one form. No command or second confirmation is needed. A dismissed or unavailable form keeps the hold. On resumption the owner can reopen it with the `arbitrate` action and the same review ID. |
| `correction` | The owner corrects within the mandate, verifies and dispatches the delta review. Before changing scope, criteria or accepted risk, submit `decision` with `changesScope: true` even below the limit. |
| `approved` or `stopped` | No automatic publication, delivery or further review. |

Accepting authorizes the displayed proposal only. A different mandate change needs a fresh answer. Keeping the original mandate rejects the change and requires a new in-scope design before edits. After the extension, even that replacement needs approval. Stopping ends the review without approval. To interrupt a stuck review manually, use `/review-loop stop <id>` in its worktree.

While held, the hook admits inspection, waiting and the owner's checkpoint. Only read-only reviewer/scout dispatches are admitted during review. Shell, evaluation, writes and other tools are held in that worktree, including in extension-enabled children. Use OMP `read` on `git://` and `pr://` for diffs. The guard applies at tool dispatch, not to independent processes, already running commands or edits from another session rooted elsewhere. Do not start a review alongside edits.

## Matching and limits

Use one stable workstream across local Git worktrees of the same clone. Pass the predecessor PR as `from` when replacing or splitting. A new PR has a fresh tier budget but inherits the workstream's evidence. Only refusals consume the PR budget: S one, M two, L three. At the limit the owner gets one extra correction and verification without prompting if the design stays within the mandate. Every subsequent refusal requires a proposal and operator decision. A later approval does not reset the counter or erase a family; the same commit is never its own predecessor. Use a new workstream for an unrelated mandate.

Matching uses one specific operation, invariant or causal mechanism. Exact normalized fields match locally. For remaining findings, the extension sends compact cards and PR/commit references to the session's configured model, not the full review or chat. This consumes model resources. A match must cite actual earlier and current findings. Invalid output leaves corrections held. Model judgments can be wrong: inspect the cited pair before choosing a design. The operator can stop a mistaken or abandoned review.

## Local data contract

The operator owns the journal; the plugin maintains it. `~/.local/state/omp-review-loop/` (override: `OMP_REVIEW_LOOP_DIR`, a dedicated private directory) holds one append-only SQLite journal per canonical Git common directory. It records worktree path, time, PR, workstream, predecessor, tier, commit, compact blocking facts, comparisons, first denied tool per review, decisions and operator actions. Never submit code, raw reports, credentials or personal data. It is not a shared issue or delivery ledger. A different clone or machine does not inherit it.

Data stays until the operator removes it. To retire a journal, close all associated sessions, then archive or remove its database with operator approval. Losing the database loses both history and outstanding holds. Counters describe recorded reviews and interventions, not estimated avoided corrections or coverage of unrecorded reviews.
