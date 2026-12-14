# omp-review-loop

Pause local corrections when a blocking finding returns, including on a replacement PR. This OMP-only plugin works without `/feature`, UW, issue credentials or a GitHub adapter. It does not publish reviews, approve a merge or change delivery rules.

## Use

Install with `omp plugin install omp-review-loop@roxabi-marketplace` from an updated catalog, or `omp plugin link ./plugins/omp-review-loop` from the checkout. Restart OMP. `/review-loop status` shows a short review summary. For an isolated run use `omp --no-extensions -e /absolute/path/to/omp-review-loop`. Set `OMP_REVIEW_LOOP=0` before starting OMP to disable its hooks and tools; this leaves history intact.

Open the reviewed Git worktree in OMP. The main agent uses the `review_loop` tool, **one action at a time**. The [procedure](skills/review-loop/SKILL.md) covers external and delegated reviews. A `reviewer` dispatch in a Git checkout requires an open review. For custom agents and external reviews, the owner starts the checkpoint explicitly; the plugin does not mine free-form conversations or infer approval from a finished job.

| State | Next action |
| --- | --- |
| `reviewing` | Review the pinned local commit. The owner submits one consolidated verdict after all required axes return. |
| `comparing` | The refusal is already durable. On error, fix the model availability or response issue, then use `retry` with the same review ID. |
| `diagnosis` | The owner steps back from the failing patch and proposes a redesign, removal or split. This does not by itself require a human decision. |
| `operator` | The proposal is in the inbox. The affected checkout stays read-only. The tool returns without a modal, so independent work can continue. |
| `correction` | The owner corrects within the mandate, verifies and dispatches the delta review. Declare any change to scope, criteria or accepted risk before editing, even below the limit. |
| `approved` or `stopped` | No automatic publication, delivery or further review. |

## Decisions

Open `/review-loop inbox` in any interactive main session, or `/review-loop inbox 42` for one PR. If several repositories have a pending PR with that number, use the full inbox and check each worktree. `arbitrate` reopens just the current review at the operator’s request. Every answer applies to the exact proposal shown, never to a replacement or to another repository.

The full dossier opens immediately. The Tern modal fits the decision, risks, technical diagnosis and review history to the available space. If the dossier is too tall, scroll the text with the arrow or page keys. The note and actions stay visible. Use Tab to select an action and Enter to submit it. The first choice leaves the proposal pending. Escape leaves this and later requests pending; earlier explicit choices still count.

**Notes.** Type a note in the Tern field or select **Ajouter une note** in a text terminal. Form hosts provide a separate field for each request. Use up to 600 characters, without sensitive data. In Tern, choose an action after editing the note. Only an explicit decision saves the note to the local journal. The owner reads it as `operatorFeedback` in `status`. A note never changes what the action authorizes. Leaving a request pending discards the draft.

**Demander une révision** requires a note. It returns the plan to its owner for a redesign within the original mandate, without authorizing the correction. A missing required note or an invalid note leaves the request pending. Existing review limits still apply.

**Interactive relays.** When asked, a main session in another checkout can call `review_loop` with `kind: "present"` and the exact `pr`, `tree`, `sha`, `review` and `decisionId` from the same local inbox. It can open the form but cannot pass an answer. The receipt reports recorded actions, not the comment. A bot needs an interactive OMP host that presents the RPC form and returns the human’s response; a headless client cannot vote. The terminal panel is local to the host, not a cropped selector on a collaboration guest. Use a form-capable relay for remote decisions. Form hosts group the requested dossiers.

### Delegate technical arbitration

In the orchestrator session, ask it to take over technical decisions for the PR, or run `/review-loop delegate 42`. Confirm the repository and session once. The PR must have a local review. If the number is ambiguous, append the absolute worktree path. `/review-loop revoke 42` returns future arbitrations to the operator. A new grant replaces the previous one. After a restart, grant the new session explicitly.

The grant covers pending and future technical arbitrations on this PR across commits and worktrees of the same clone, even on a strict budget. It does not transfer to a replacement PR. The orchestrator can authorize a correction, request a different plan or stop without approval. It must include guidance for the owner, available as `coordinatorFeedback` in `status`. The operator can still decide directly. The first valid answer closes the proposal.

A structural fix needed to meet the original criterion counts as technical. Changing scope, criteria or accepted risk still requires the operator. Delegation never skips diagnosis, a fresh verdict or a required regression check. It cannot approve or merge a PR.

**Speculative hardening is not a blocker.** The owner checks whether the problem can occur with current callers or violates a committed criterion before recording a verdict. A risk that would arise only if a new client were built later does not require code or a human decision. An existing client that can lose data on its next retry is a real case even if its frequency is unknown. If an unsupported risk reaches the inbox, the assigned orchestrator can send it back with a reason (`reviewRiskOnly`, `revise` only). This keeps edits on hold until a different plan respects the original mandate. It does not accept additional risk.

Accepting authorizes only the displayed proposal. Keeping the original mandate requires a new in-scope design; after exhaustion it still needs approval. Stopping ends the review without approval. To interrupt a stuck review manually, use `/review-loop stop <id>` in its worktree. A confirmed or rejected proposal wakes the waiting owner, including after a session restore. If the owner no longer runs, resume its session and check status.

**Withdrawing an exception.** When the original mandate can be met, the proposing main session can use `review_loop` → `withdraw` in the same checkout with the exact `tree`, `review`, `sha` and `decisionId` from `status`. Only a pending change to scope, criteria or risk is eligible. A withdrawal records its own event, not an operator answer. The review returns to `diagnosis` with the same findings, history and budget. Submit a replacement within the original mandate; edits remain held until `correction`. A stale inbox answer cannot revive a withdrawn proposal. Withdrawal cannot undo an answer or skip a technical budget hold.

**Upgrading a waiting owner.** In 0.2, dismiss the original dialog without answering and let the `decision` call finish. After upgrading, restart OMP and resume the original session in its worktree, not a fork or a new conversation. For an older proposal the plugin must find the original `decision` call paired with its matching pending result. A missing receipt, a moved or forked session, or merely seeing `status` cannot prove authorship. Leave the hold for normal arbitration if proof is unavailable. Never edit the journal to repair it.

`bun --no-install ./inbox.ts` prints the pending list as JSON for a local monitor. It reads journals without opening a Git checkout or writing to them. Keep the output private. Dispatchers pass their OMP process ID, session ID and `OMP_REVIEW_DISPATCH_INSTANCE` as `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION` and `OMP_REVIEW_COORDINATOR_INSTANCE`. Keep the original values when resuming workers. This launch identity is distinct from an explicit grant. The orchestrator checks `delegated` before using `coordinate` on an exact proposal.

While held, the hook admits inspection, waiting and the owner's checkpoint. Only read-only reviewer/scout dispatches are admitted during review. Shell, evaluation, writes and other tools are held in that worktree, including in extension-enabled children. Use OMP `read` on `git://` and `pr://` for diffs. The guard applies at tool dispatch, not to independent processes, already running commands or edits from another session rooted elsewhere. Do not start a review alongside edits.

## Matching and limits

Use one stable workstream across worktrees of the same clone. Pass the predecessor PR as `from` when replacing or splitting. A new PR has a fresh tier budget but inherits the workstream’s evidence. Only refusals consume the PR budget: S one, M two, L three. Approval never resets it. A merge whose first parent was approved on this PR and whose findings do not recur is classified as an integration, not a recurrence. This does not reset the budget either.

**Step back before another fix.** On a recurrence or at the tier limit, the owner must explain why the current approach fails and assess how likely a design flaw is. The assessment distinguishes a local mistake from a structural problem, such as two modules owning the same state. It names evidence or a way to resolve uncertainty. This is separate from the likelihood of harm to users. The owner identifies where the invariant belongs, corrects there and verifies a regression case with the affected callers. The dossier shows the reasoning when arbitration is needed.

A plan counts as failed when the next review of its PR or a linked replacement (`from`) checks a different commit and matches the blocker directly against the review that authorized the plan. Authorization alone is not a failure. If a parallel review is shown instead, the plugin checks the plan source separately. When the same plan returns (ignoring case and whitespace), even in a request to change the mandate, the plugin checks the current blockers against the findings that survived that plan. A shared connection to a third finding is not enough to reject it.

The first `begin` freezes the PR budget. `strict` (default, including earlier journals) permits one design-led correction and verification at the limit. For new manual PRs, use `bounded` when the explicit mandate and repository both allow it. It permits one more technical correction after a fresh diagnosis, delegated to the original coordinator if dispatched. A further refusal needs a decision from the operator or the explicitly designated orchestrator. For impact fields and classification see the [procedure](skills/review-loop/SKILL.md).

Matching uses one specific operation, invariant or causal mechanism. Exact normalized fields match locally. For remaining findings, the extension sends compact cards and PR/commit references to the session's configured model, not the full review or chat. This consumes model resources. A match must cite actual earlier and current findings. Invalid output leaves corrections held. Model judgments can be wrong: inspect the cited pair before choosing a design. The operator can stop a mistaken or abandoned review.

## Local data contract

The operator owns the journal; the plugin maintains it. `~/.local/state/omp-review-loop/` (override: `OMP_REVIEW_LOOP_DIR`, a dedicated private directory) holds one append-only SQLite journal per canonical Git common directory. It records worktree path, time, PR, workstream, predecessor, tier, commit, compact blocking facts, comparisons, first denied tool per review, decisions, withdrawals, operator actions and, for delegation, the coordinator PID and a session fingerprint. Never submit code, raw reports, credentials or personal data. It is not a shared issue or delivery ledger. A different clone or machine does not inherit it.

Data stays until the operator removes it. To retire a journal, close all associated sessions, then archive or remove its database with operator approval. Losing the database loses both history and outstanding holds. Counters describe recorded reviews and interventions, not estimated avoided corrections or coverage of unrecorded reviews.
