# omp-review-loop

Pause local corrections when a blocking finding returns, including on a replacement PR. This OMP-only plugin works without `/feature`, UW, issue credentials or a GitHub adapter. It does not publish reviews, approve a merge or change delivery rules.

## Use

Install with `omp plugin install omp-review-loop@roxabi-marketplace` from an updated catalog, or `omp plugin link ./plugins/omp-review-loop` from the checkout. Restart OMP. `/review-loop status` shows a short review summary. For an isolated run use `omp --no-extensions -e /absolute/path/to/omp-review-loop`. Set `OMP_REVIEW_LOOP=0` before starting OMP to disable its hooks and tools; this leaves history intact.

Open the reviewed Git worktree in OMP. The main agent uses the `review_loop` tool, **one action at a time**. The [procedure](skills/review-loop/SKILL.md) covers external and delegated reviews. A `reviewer` dispatch in a Git checkout requires an open review. For custom agents and external reviews, the owner starts the checkpoint explicitly; the plugin does not mine free-form conversations or infer approval from a finished job.

Since 0.9, only the action names and a small envelope are always loaded. Use `{"action":{"kind":"verdict","help":true}}` to see one action's argument schema without running it. To execute, put the fields other than `kind` in `action.argsJson` as one JSON object string, not alongside `kind`. No-argument actions such as `{"action":{"kind":"status"}}` and human `/review-loop` commands are unchanged. Restart OMP after upgrading so the loaded tool matches the procedure.

Help is read-only. Execution retains write-tier approval. For `coordinate`, always include an explicit `action` in `argsJson`, even for a bounded coordinator confirming without feedback. A proposal key alone never authorizes a correction.

| State | Next action |
| --- | --- |
| `reviewing` | Review the pinned local commit. The owner submits one consolidated verdict after all required axes return. |
| `comparing` | The refusal is already durable. On error, fix the model availability or response issue, then use `retry` with the same review ID. |
| `diagnosis` | The owner steps back from the failing patch and proposes a redesign, removal or split. This does not by itself require a human decision. |
| `operator` | The proposal is in the inbox. The affected checkout stays read-only. The tool returns without a modal, so independent work can continue. |
| `correction` | The owner corrects within the mandate, verifies and dispatches the delta review. Declare any change to scope, criteria or accepted risk before editing, even below the limit. |
| `approved` or `stopped` | No automatic publication, delivery or further review. |

## Decisions

- `/review-loop open D001` opens exactly that proposal in an interactive main session, even in a different project. The command appears in the notification. In a terminal with OMP assistant links enabled, pick the decision link in the assistant's reply. Tern's native view uses the **Orchestrators** widget instead (both `omp-identity` plugins ≥0.3.0).
- `/review-loop pending` lists decisions you can settle that are waiting for you, including stale delegations. A live coordinator handles its technical queue quietly. You can still intervene with `/review-loop inbox` or open the exact reference.
- `/review-loop autonomous` lists confirmations by a coordinator or independent assessor. Inspect the rationale, risks and alternative when provided. A favorable verdict summarizes this PR since its previous approval or stop: the count and up to three recent confirmations. A split or replacement also includes the exact predecessor correction it applies, not unrelated decisions from the same workstream.
- `/review-loop history` lists local decisions across repositories. Select one to inspect it. Closed dossiers show the outcome, respondent and any comment, with no voting controls. A replacement gets a new reference; an old link never answers the replacement.
- `D001`, `D002`, …, `D1000` are local to the same operator state directory. The first import includes older arbitrations in chronological order; later discoveries never renumber earlier references. Only proposals requiring arbitration get numbers. Internal review and journal IDs are not decision references.

Open `/review-loop inbox` in any interactive main session, or `/review-loop inbox 42` for one PR. If several repositories have a pending PR with that number, use the full inbox and check each worktree. `arbitrate` reopens just the current review at the operator’s request. Every answer applies to the exact proposal shown, never to a replacement or to another repository.

A pending decision opens with the recommendation, problem, tradeoff and risk. In the terminal, **Détails** shows the plan, alternative when recorded, evidence and previous attempt without voting. Return to the decision with your draft intact. On form hosts the evidence follows the choices. Older requests without a recommendation or tradeoff open in full.

Press **F2** to read the conversation, then **F3** to restore the decision with your draft intact. Neither action submits a response. Scroll with the arrow or page keys. After restoring, click an action or press **F4** to unlock keyboard choices, then Tab to select and Enter to submit. The first choice leaves the proposal pending. Escape on a decision leaves this and later requests pending; earlier explicit choices still count.

**Notes.** Type a note in the Tern field or select **Ajouter une note** in a text terminal. Form hosts provide a separate field for each request. Use up to 600 characters, without sensitive data. In Tern, choose an action after editing the note. Only an explicit decision saves the note to the local journal. The owner reads it as `operatorFeedback` in `status`. A note never changes what the action authorizes. Leaving a request pending discards the draft.

**Demander une révision** requires a note. It returns the plan to its owner for a redesign within the original mandate, without authorizing the correction. A missing required note or an invalid note leaves the request pending. Existing review limits still apply.

**Interactive relays.** When asked, a main session in another checkout can call `review_loop` with `kind: "present"` and the exact `pr`, `tree`, `sha`, `review`, `decisionId` and opaque `binding` from the selected local inbox or status entry. The binding identifies the original journal and proposal, not just the checkout path. For older requests without it, use `/review-loop open D###` with the original reference. A relay can open the form but cannot pass an answer. The receipt reports recorded actions, not the comment. A bot needs an interactive OMP host that presents the RPC form and returns the human’s response; a headless client cannot vote. The terminal panel is local to the host, not a cropped selector on a collaboration guest. Use a form-capable relay for remote decisions. Form hosts group the requested dossiers.

### Delegate technical arbitration

**Session autonomy is opt-in.** In standalone OMP the first new `bounded` review offers a choice. That includes a new manual stream whose first `begin` omits `budget`, which defaults to `bounded` (see below). In Tern the orchestrator calls `review_loop` with `{"action":{"kind":"prepare-dispatch"}}` before each supervised `launch` or `add` batch. Either entry point offers the same native confirmation once. It covers new bounded workstreams of this session across local clones. It never upgrades current work, strict budgets or earlier grants. Cancelling leaves the original rules in force. A headless call or shell launch alone cannot grant authority.

- To opt in later, run `/review-loop delegate session` in the originating session. Use `/review-loop revoke blocks` to revoke the session grant or `/review-loop revoke 42 [tree]` to exclude one PR. A later grant cannot revive work from a revoked session grant.
- Local omissions stay with the developer. For structural corrections a supervised worker waits for the coordinator. Standalone OMP asks an independent model invocation with no session transcript or executable tools. It sees the decision, compact findings and previous failure evidence, not the repository. It uses the configured advisor on the session provider or a fresh context on the session model.
- A major reversible redesign or two failed attempts on one obligation also require independent agreement in supervised work. A conflicting opinion, missing evidence, stalled progress, a consequential choice between alternatives or any change to the mandate goes to the operator before editing. The journal records who decided and why. Only a new review can approve the corrected commit.

For a manual change, choose either scope in the orchestrator session and confirm:

- `/review-loop delegate 42 [tree]` covers pending and future technical arbitrations on that PR across commits and worktrees of the same clone, even on a strict budget. The PR must have a local review; provide the absolute worktree path if the number is ambiguous. It does not transfer to a replacement PR. `/review-loop revoke 42 [tree]` returns that PR's future arbitrations to the operator.
- `/review-loop delegate blocks` covers current and future blocks launched by this orchestrator across clones. `/review-loop revoke blocks` revokes that grant. An explicit per-PR grant or revocation overrides the block grant for that PR.

After restarting OMP, restore the original session and confirm grouped reactivation. Only PR grants with a matching checkout and clone are offered. Recovery leaves pending decisions unanswered and exclusions intact. Restoring PR grants does not authorize all blocks. If you skip reactivation, use `/review-loop resume` later. Older grants without recoverable lineage need a new `/review-loop delegate <PR> [tree]`.

The orchestrator can authorize a correction, request a different plan or stop without approval. It must include guidance for the owner, available as `coordinatorFeedback` in `status`. The operator can still decide directly. The first valid answer closes the proposal.

Without session autonomy, only one delegated technical confirmation beyond the tier limit is allowed per stream cycle, across linked split and replacement PRs. Later technical holds return to the operator; an explicit delegate may only `revise` or `stop`. Human confirmation does not reset the cap; approval or stop does. Check `delegatedCapReached` for this restriction.

The `delegated` tool result selects only actionable proposals. Its `reactivation` field identifies recoverable stale block and PR grants; `unavailable` lists pending stale decisions that cannot currently be acted on. Stale delegation-bearing pending entries and status report their `delegationScope`, numeric `delegationId` and `reactivationRequired: true`; status retains operator authority until reactivation.

For a new review, use a bounded launch when the explicit mandate and repository permit a second technical extension. In a Tern worker brief include this standalone line:

```text
Budget de la première revue : bounded
```

Pass the budget as `OMP_REVIEW_BUDGET` together with the complete `OMP_REVIEW_COORDINATOR*` identity described below. The worker specifies the same budget on a new PR’s first `begin`. An omitted budget defaults to `bounded` only for a bounded launch with that identity, or for the first `begin` of a new stream in a standalone manual session with no launch variables at all and no `from`. A strict launch, a partial or unknown launch, a split or replacement and an existing stream never receive this default. Either an explicit `strict` or a strict launch takes precedence. Existing PR budgets remain frozen. Budget and delegation are independent: without an explicit grant the original bounded dispatcher may decide only one extra technical correction. Neither mechanism transfers scope, criteria, risk acceptance, approval or merge.

For a technical proposal, an automatic bounded coordinator or explicitly delegated orchestrator can send `coordinate` with `action: "analyze"` and 1–600 characters of feedback. This requests architecture and code-smell analysis instead of answering; edits stay paused. It cannot be used for risk, scope or criteria. The owner returns a fresh decision ID with `designReview.codeSmell` and `designReview.callers` (at most 600 characters each), evidence including the absence of a smell if applicable, the invariant's path to the responsible layer, a regression case in `brief.check` and layer rationale in `impact.why`. The analysis may justify the same plan and consumes no new budget.

If the analysis reveals a change to scope, criteria or accepted risk, the owner submits that change with the same evidence for the operator. The coordinator cannot accept it.

Status, `delegated` and the inbox expose `arbitrationCount`, `arbitrationChain` and, when available, `previousArbitration` (`review`, `decisionId`, `plan`). A chain begins at the second technical hold on the same clone and PR since the last favorable verdict or stop, including new heads and revisions, regardless of who answered the first hold. Re-reads, scope or criteria holds and analysis replies do not add to the count. A chain is not proof of a design flaw. In Tern, actionable requests with `analysisRequired: true` require `analyze` before `confirm` or `revise`. A capped delegate can `revise` or `stop` without analysis; `analyze` is unavailable. Outside Tern, analysis is optional when available. Recheck `delegated` on the next signal: a technical reply has a new ID and requires a decision, not another automatic analysis. Stopping and human arbitration remain available.

A structural fix needed to meet the original criterion counts as technical. Changing scope, criteria or accepted risk still requires the operator. Delegation never skips diagnosis, a fresh verdict or a required regression check. It cannot approve or merge a PR.

**Speculative hardening is not a blocker.** The owner checks whether the problem can occur with current callers or violates a committed criterion before recording a verdict. A risk that would arise only if a new client were built later does not require code or a human decision. An existing client that can lose data on its next retry is a real case even if its frequency is unknown. If an unsupported risk reaches the inbox, the assigned orchestrator can send it back with a reason (`reviewRiskOnly`, `revise` only). This keeps edits on hold until a different plan respects the original mandate. It does not accept additional risk.

Accepting authorizes only the displayed proposal. Keeping the original mandate requires a new in-scope design; after exhaustion it still needs approval. Stopping ends the review without approval. To interrupt a stuck review manually, use `/review-loop stop <id>` in its worktree. A confirmed or rejected proposal wakes the waiting owner, including after a session restore. If the owner no longer runs, resume its session and check status.

**Withdrawing an exception.** When the original mandate can be met, the proposing main session can use `review_loop` → `withdraw` in the same checkout with the exact `tree`, `review`, `sha` and `decisionId` from `status`. Only a pending change to scope, criteria or risk is eligible. A withdrawal records its own event, not an operator answer. The review returns to `diagnosis` with the same findings, history and budget. Submit a replacement within the original mandate; edits remain held until `correction`. A stale inbox answer cannot revive a withdrawn proposal. Withdrawal cannot undo an answer or skip a technical budget hold.

**Upgrading a waiting owner.** In 0.2, dismiss the original dialog without answering and let the `decision` call finish. After upgrading, restart OMP and resume the original session in its worktree, not a fork or a new conversation. For an older proposal the plugin must find the original `decision` call paired with its matching pending result. A missing receipt, a moved or forked session, or merely seeing `status` cannot prove authorship. Leave the hold for normal arbitration if proof is unavailable. Never edit the journal to repair it.

`bun --no-install ./inbox.ts` prints a JSON array of pending decisions for a local monitor. Warnings about missing or unreadable journals go to stderr, even when the array is empty. It reads journals without opening a Git checkout or writing to them. Keep the output private. Dispatchers pass their OMP process ID, session ID and `OMP_REVIEW_DISPATCH_INSTANCE` as `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION` and `OMP_REVIEW_COORDINATOR_INSTANCE`. Keep the original values when resuming workers. This launch identity is distinct from an explicit grant. The orchestrator checks `delegated` before using `coordinate` on an exact proposal.

For new supervised work only, snapshot `OMP_REVIEW_DISPATCH_AUTONOMY` at launch as `OMP_REVIEW_COORDINATOR_AUTONOMY` in the worker. Preserve absence too. This number is not authority: the original dispatch fingerprint and live grant must also match. An old launcher without this field keeps its prior rules. A later opt-in cannot enroll an already launched worker.

While held, the hook admits inspection, waiting and the owner's checkpoint. Only read-only reviewer/scout dispatches are admitted during review. Shell, evaluation, writes and other tools are held in that worktree, including in extension-enabled children. Use OMP `read` on `git://` and `pr://` for diffs. The guard applies at tool dispatch, not to independent processes, already running commands or edits from another session rooted elsewhere. Do not start a review alongside edits.

## Matching and limits

`review_loop` reports `convergence` alongside the checkpoint. An optional `decision.assessment` distinguishes a local omission, structural correction, major redesign or human trade-off. The most demanding finding governs the proposal. A change to the mandate always belongs to the operator. Diff size is not a decision criterion.

`failures` is the highest count on a single current invariant, not a sum across blockers. Copy the target finding’s invariant into an assessed technical decision. When a head implements that plan, pass its numeric `decisionId` as `appliedDecision` on `begin`, whether on the same PR or a linked PR. A receipt counts at its first failed comparison only. Several plans that fail on the same commit for one obligation count once, but none may be repeated. A shared prerequisite or integration without the fix does not count.

The first proof in journal order fixes the failed commit for a receipt. A later comparison can establish that two findings express the same obligation. It cannot move an already counted attempt to an earlier commit.

Every new linked PR of an opted-in stream must specify either `appliedDecision` or `prerequisite: true` (no correction carried over). This applies even when the predecessor is still in review. An ambiguous request starts no review. Revising a structural proposal requires a fresh assessment at least as demanding as the previous one. New failed approaches learned while the coordinator is deciding invalidate that proposal’s delegated authority.

Seek independent expertise for major architecture choices and after two failures. Give the alternative, what the new plan removes and the observation supporting a different hypothesis. If no clear solution emerges, declare the operator choice and its impact before editing. The assessment is diagnostic: use the actual phase and authority for permissions.

Use one stable workstream across worktrees of the same clone. Pass the predecessor PR as `from` when replacing or splitting. A new PR has a fresh tier budget but inherits the workstream’s evidence. Only refusals consume the PR budget: S one, M two, L three. Approval never resets it. A merge whose first parent was approved on this PR and whose findings do not recur is classified as an integration, not a recurrence. This does not reset the budget either.

On recurrence or at the tier limit, avoid stacking client state machines on the same invariant: prefer simplifying away the race surface, splitting, or removing it. Data loss/corruption, security/ACL/isolation failures, crashes and broken normal flow block even at unmeasured frequency. Transient sub-second UI concurrency artifacts protected by an existing server/write guard belong in `Known limits` and a follow-up issue.

**Step back before another fix.** On a recurrence or at the tier limit, the owner must explain why the current approach fails and assess how likely a design flaw is. The assessment distinguishes a local mistake from a structural problem, such as two modules owning the same state. It names evidence or a way to resolve uncertainty. This is separate from the likelihood of harm to users. The owner identifies where the invariant belongs, corrects there and verifies a regression case with the affected callers. The dossier shows the reasoning when arbitration is needed.

A structural plan fails when a different commit carrying its receipt still violates its target invariant. If the displayed match hides a rewording, the plugin compares the obligations separately and records the result for replay. It rejects the same plan (ignoring case and whitespace) for that invariant, not for an unrelated blocker. Older plans without an assessment retain the direct-witness check. Authorization alone is not a failure.

The first `begin` freezes the PR budget. `strict` (the budget of earlier journals and of every launched, linked or existing stream that does not say otherwise; pass it explicitly when instructions restrict or leave the budget unclear) permits one design-led correction and verification at the limit. Use `bounded` when the explicit mandate and repository both allow it; a new standalone manual stream that omits `budget` gets it. Without session autonomy it permits one more technical correction after a fresh diagnosis, assigned to the original coordinator if dispatched. With session autonomy, the tier still triggers diagnosis, but further technical corrections depend on evidence of progress for the affected obligation. For impact fields and classification see the [procedure](skills/review-loop/SKILL.md).

Matching uses one specific operation, invariant or causal mechanism. Exact normalized fields match locally. For remaining findings, the extension sends compact cards and PR/commit references to the session's configured model, not the full review or chat. This consumes model resources. A match must cite actual earlier and current findings. Invalid output leaves corrections held. Model judgments can be wrong: inspect the cited pair before choosing a design. The operator can stop a mistaken or abandoned review.

## Local data contract

The operator owns the journals; the plugin maintains them. `~/.local/state/omp-review-loop/` (override: `OMP_REVIEW_LOOP_DIR`, a dedicated operator-owned private directory) holds one append-only SQLite journal per canonical Git common directory and a shared local append-only `orchestrators.sqlite` alongside them. The per-clone journals record worktree path, time, PR, workstream, predecessor, tier, commit, compact blocking facts, comparisons, first denied tool per review, decisions, withdrawals and operator actions. New explicit grants and dispatches, including strict launches, record a hashed stable orchestrator session identity and launch fingerprint; raw session IDs are not stored. Never submit code, raw reports, credentials or personal data. These are not a shared issue or delivery ledger: review history remains per clone and the local store does not follow another machine.

`omp-review-loop` maintains the operator's shared `decisions.sqlite` in the same private directory. It records the mapping from a stable number to a journal, entry and timestamp; dossiers, comments and permissions stay in their original journals. Keep this file with the journals when backing up or restoring local state. Removing it loses the numbering. The Tern widget requests presentation only; closing a dossier never grants permission.

A typed number is local to the current directory and backup. After restoring or moving state, check `/review-loop history` before relying on an old number. Clickable links and widget requests also identify the original proposal; a mismatched link is rejected. If numbering is unavailable, `/review-loop history` still lists readable dossiers, including closed responses and comments. Entries without an assigned number appear as “Sans numéro”. `/review-loop inbox` lists pending decisions only.

Data stays until the operator removes it. To retire a journal, close all associated sessions, then archive or remove its database with operator approval. Losing the database loses both history and outstanding holds. An absent indexed journal is reported as unavailable: the index cannot distinguish an archive from accidental loss. It does not block decisions or grant recovery in active clones. An unreadable file still on disk blocks grouped recovery. Counters describe recorded reviews and interventions, not estimated avoided corrections or coverage of unrecorded reviews.
