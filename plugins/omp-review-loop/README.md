# omp-review-loop

Pause local corrections when a blocking finding returns, including on a replacement PR. This OMP-only plugin works without `/feature`, UW, issue credentials or a GitHub adapter. It does not publish reviews, approve a merge or change delivery rules.

## Use

Install with `omp plugin install omp-review-loop@roxabi-marketplace` from an updated catalog, or `omp plugin link ./plugins/omp-review-loop` from the checkout. Restart OMP. `/review-loop status` shows a short review summary. For an isolated run use `omp --no-extensions -e /absolute/path/to/omp-review-loop`. Set `OMP_REVIEW_LOOP=0` before starting OMP to disable its hooks and tools; this leaves history intact.

Open the reviewed Git worktree in OMP. The main agent uses the `review_loop` tool, **one action at a time**. The [procedure](skills/review-loop/SKILL.md) covers external and delegated reviews. A `reviewer` dispatch in a Git checkout requires an open review. For custom agents and external reviews, the owner starts the checkpoint explicitly; the plugin does not mine free-form conversations or infer approval from a finished job.

Since 0.9, only the action names and a small envelope are always loaded. Use `{"action":{"kind":"verdict","help":true}}` to see one action's argument schema without running it. To execute, put the fields other than `kind` in `action.argsJson` as one JSON object string, not alongside `kind`. No-argument actions such as `{"action":{"kind":"status"}}` and human `/review-loop` commands are unchanged. Restart OMP after upgrading so the loaded tool matches the procedure.

Help is read-only. Execution retains write-tier approval. For `coordinate`, always include an explicit `action` and 1–600 characters of `feedback` in `argsJson`. A proposal key alone never authorizes a correction.

| State | Next action |
| --- | --- |
| `reviewing` | Review the pinned commit. Cat A always blocks; Cat B blocks on round 1 only; Cat C goes to Known limits with approve. From round 2, check only closed blockers and no Cat A regression. |
| `comparing` | The refusal is already durable. On error, fix the model availability or response issue, then use `retry` with the same review ID. |
| `diagnosis` | Step back from the failing patch. Past the tier limit (`exitGate`), propose ship, simplify or stop instead of another local patch. |
| `operator` | The proposal is in the inbox. Past the limit, the within-mandate exit gate is ship, simplify or stop. The checkout stays read-only. |
| `correction` | Correct within the mandate, or, after ship, record non-Cat-A findings in Known limits and request the final approve verdict. Ship is not approval and adds no feature edits. |
| `approved` or `stopped` | No automatic publication, delivery or further review. |

## Decisions

- `/review-loop open D001` opens exactly that proposal in an interactive main session, even in a different project. The command appears in the notification. In a terminal with OMP assistant links enabled, pick the decision link in the assistant's reply. Tern's native view uses the **Orchestrators** widget instead (both `omp-identity` plugins ≥0.3.0).
- `/review-loop pending` lists decisions you can settle that are waiting for you, including stale delegations. A live coordinator handles its technical queue quietly. You can still intervene with `/review-loop inbox` or open the exact reference.
- `/review-loop autonomous` lists confirmations by a coordinator (or, in histories before 0.18.0, an independent assessor). Inspect the rationale, risks and alternative when provided. A favorable verdict summarizes this PR since its previous approval or stop: the count and up to three recent confirmations. A split or replacement also includes the exact predecessor correction it applies, not unrelated decisions from the same workstream.
- `/review-loop history` lists local decisions across repositories. Select one to inspect it. Closed dossiers show the outcome, respondent and any comment, with no voting controls. A replacement gets a new reference; an old link never answers the replacement.
- `D001`, `D002`, …, `D1000` are local to the same operator state directory. The first import includes older arbitrations in chronological order; later discoveries never renumber earlier references. Only proposals requiring arbitration get numbers. Internal review and journal IDs are not decision references.

Open `/review-loop inbox` in any interactive main session, or `/review-loop inbox 42` for one PR. If several repositories have a pending PR with that number, use the full inbox and check each worktree. `arbitrate` reopens just the current review at the operator’s request. Every answer applies to the exact proposal shown, never to a replacement or to another repository.

**Decision fields.** Since 0.20.0 a proposal has five short fields: `kind` (`technical` keeps the mandate; `scope`, `criteria` and `risk` go to the operator), `problem` (observable failure and reachable trigger), `action` (the change, naming what it removes or simplifies), `cost` (the concrete downside) and `check` (a case that fails before and passes after). Cards and history are titled by `action`. Journals keep their older 22-field and 0.2 proposals as written; history, `open D###`, status and replay still read them.

A pending decision opens with the action, problem and cost. In the terminal, **Détails** expands the check, blocking findings and previous attempt below the summary. Your note stays in place. Press Enter or Escape to collapse the evidence without voting. After collapsing it or returning from the note editor, Enter and Escape are inactive so a held key cannot discard your draft. Click an action, select one with Tab or press **F4** to reactivate those keys without selecting. On form hosts the evidence follows the choices. Older requests without a recommendation or tradeoff open in full.

Press **F2** to read the conversation, then **F3** to restore the decision with your draft intact. Neither action submits a response. Scroll with the arrow or page keys. After restoring, click an action or press **F4** to unlock keyboard choices, then Tab to select and Enter to submit. The first choice leaves the proposal pending. Escape on a decision leaves this and later requests pending; earlier explicit choices still count.

**Notes.** Type a note in the Tern field or select **Ajouter une note** in a text terminal. Form hosts provide a separate field for each request. Use up to 600 characters, without sensitive data. In Tern, choose an action after editing the note. Only an explicit decision saves the note to the local journal. The owner reads it as `operatorFeedback` in `status`. A note never changes what the action authorizes. Leaving a request pending discards the draft.

**Demander une révision** (`revise`) requires a note and asks for a different plan. For example, you can ask for a smaller scope. The owner submits the cut as `scope` for a new operator decision, even if a coordinator requested the revision. No edits are authorized and review limits stay unchanged. A missing or invalid note leaves the proposal pending.

**Garder le mandat initial** (`keep`) rejects the proposed exception: the next plan must stay within the original mandate. Earlier `keep` records retain that meaning, even with a note. `status` reports `originalMandateOnly: true` after `keep`, withdrawal or a coordinator returning an unsupported risk.

**Interactive relays.** When asked, a main session in another checkout can call `review_loop` with `kind: "present"` and the exact `pr`, `tree`, `sha`, `review`, `decisionId` and opaque `binding` from the selected local inbox or status entry. The binding identifies the original journal and proposal, not just the checkout path. For older requests without it, use `/review-loop open D###` with the original reference. A relay can open the form but cannot pass an answer. The receipt reports recorded actions, not the comment. A bot needs an interactive OMP host that presents the RPC form and returns the human’s response; a headless client cannot vote. The terminal panel is local to the host, not a cropped selector on a collaboration guest. Use a form-capable relay for remote decisions. Form hosts group the requested dossiers.

### Delegate technical arbitration

**One session mandate.** The only delegated authority is a per-session coordinator mandate stored in `orchestrators.sqlite`. In standalone OMP the first new `bounded` review offers it. That includes a new manual stream whose first `begin` omits `budget`, which defaults to `bounded` (see below). In Tern the orchestrator calls `review_loop` with `{"action":{"kind":"prepare-dispatch"}}` before each supervised `launch` or `add` batch. Either entry point offers the same native confirmation once. It covers new bounded workstreams of this session across local clones. It never upgrades current work, strict budgets or earlier grants. Cancelling, refusing, revoking or running without UI grants nothing: the operator keeps every decision that needs a decider. A headless call or shell launch alone cannot grant authority.

- To opt in later, run `/review-loop delegate session` in the originating session. `/review-loop revoke session` (tool `revoke-session`) ends the mandate for good; a later opt-in opens a new mandate that cannot revive work covered by the revoked one. `/review-loop revoke 42 [tree]` (tool `revoke` with `pr` and optional `tree`) excludes one PR and the PRs linked after it; nothing restores an exclusion.
- Local omissions within the tier limit stay with the developer. A supervised worker waits for the coordinator when a finding's invariant recurs across commits and on the single extension past the tier limit. A technical replacement after `revise`, `keep` or `analyze` keeps at least its original level. Standalone OMP has no technical decider: those plans go to the operator.
- Past the extension, the exit gate goes to the operator. An exact repeat of a failed plan or any change to the mandate also goes to the operator before editing. The journal records who decided and why. Only a new review can approve the corrected commit.

**Launch-time consent.** A worker joins only the mandate that was already live when it was launched. It reads `orchestrators.sqlite` itself at `begin`, so consent given in the orchestrator reaches workers launched afterwards from any shell, including one opened before the consent. The launch instant is `OMP_REVIEW_DISPATCH_AT` (milliseconds since the epoch), which the launcher sets at dispatch and keeps when it resumes the worker. A worker without it, or with an instant after its own process start, joins no mandate: a worker cannot infer its dispatch, since a resume or a session relocation resets what it could read. Consent recorded in the same millisecond counts as later, and a launch made while the holding orchestrator was shut down joins nothing. Consent given later never reaches an already launched worker, an already open stream or a PR linked to a stream without the mandate. A worker never continues a standalone opted-in stream as a bounded linked PR.

After restarting OMP, restore the original session and confirm the reactivation of its mandate. Reactivation leaves pending decisions unanswered and exclusions intact. If you skip it, use `/review-loop resume` later. The mandate covers a worker only if the instance that launched it held the mandate at that moment: workers launched before a clean shutdown keep it after reactivation, workers launched before a crash do not (nothing proves the orchestrator was still running), and workers launched by the restarted session before its reactivation never get it.

The orchestrator can authorize a correction, request a different plan or stop without approval. Every answer must include guidance for the owner, available as `coordinatorFeedback` in `status`. The operator can still decide directly. The first valid answer closes the proposal.

**Before 0.19.0** a bounded launch let its coordinator confirm the single extension without a grant, and `delegate <PR>` and `delegate blocks` granted per-PR and block delegations. These are gone. Their recorded events still replay; a recorded per-PR grant or block grant no longer gives authority, and a PR carrying a recorded per-PR grant stays with the operator.

The `delegated` tool result selects only actionable proposals. Its `reactivation.session` field says whether this session holds a stale mandate; `unavailable` lists pending stale decisions that cannot currently be acted on. Stale pending entries and status report their numeric `delegationId` and `reactivationRequired: true`; status retains operator authority until reactivation.

For a new review, use a bounded launch when the explicit mandate and repository permit a second technical extension. In a Tern worker brief include this standalone line:

```text
Budget de la première revue : bounded
```

Pass the budget as `OMP_REVIEW_BUDGET` together with the complete `OMP_REVIEW_COORDINATOR*` identity described below. The worker specifies the same budget on a new PR’s first `begin`. An omitted budget defaults to `bounded` only for a bounded launch with that identity, or for the first `begin` of a new stream in a standalone manual session with no launch variables at all and no `from`. A strict launch, a partial or unknown launch, a split or replacement and an existing stream never receive this default. Either an explicit `strict` or a strict launch takes precedence. Existing PR budgets remain frozen. Budget and delegation are independent: without the session mandate, the operator decides the bounded extension of a supervised worker. Neither mechanism transfers scope, criteria, risk acceptance, approval or merge.

For a technical proposal, the coordinator holding the session mandate can send `coordinate` with `action: "analyze"` and 1–600 characters of feedback. This requests architecture and code-smell analysis instead of answering; edits stay paused. It cannot be used for risk, scope or criteria. The owner returns a fresh five-field decision: the evidence for a smell or its absence and the responsible layer in `problem`, the plan in `action`, a regression case across callers in `check`. The analysis may justify the same plan and consumes no new budget.

If the analysis reveals a change to scope, criteria or accepted risk, the owner submits that change with the same evidence for the operator. The coordinator cannot accept it.

Status, `delegated` and the inbox expose `arbitrationCount`, `arbitrationChain` and, when available, `previousArbitration` (`review`, `decisionId`, `plan`). A chain begins at the second technical hold on the same repository and PR since the last favorable verdict or stop, including new heads and revisions, regardless of who answered the first hold. Re-reads, scope or criteria holds and analysis replies do not add to the count. A chain is not proof of a design flaw. In Tern, actionable requests with `analysisRequired: true` require `analyze` before `confirm` or `revise`. Outside Tern, analysis is optional when available. Recheck `delegated` on the next signal: a technical reply has a new ID and requires a decision, not another automatic analysis. Stopping and human arbitration remain available.

A structural fix needed to meet the original criterion counts as technical. Changing scope, criteria or accepted risk still requires the operator. Delegation never skips diagnosis, a fresh verdict or a required regression check. It cannot approve or merge a PR.

**Speculative hardening is not a blocker.** The owner checks whether the problem can occur with current callers or violates a committed criterion before recording a verdict. A risk that would arise only if a new client were built later does not require code or a human decision. An existing client that can lose data on its next retry is a real case even if its frequency is unknown. If an unsupported risk reaches the inbox, the assigned orchestrator can send it back with a reason (`reviewRiskOnly`, `revise` only). This keeps edits on hold until a different plan respects the original mandate. It does not accept additional risk.

Accepting authorizes only the displayed proposal. Keeping the original mandate requires a new in-scope design; after exhaustion it still needs approval. Stopping ends the review without approval. To interrupt a stuck review manually, use `/review-loop stop <id>` in its worktree. A confirmed or rejected proposal wakes the waiting owner, including after a session restore. If the owner no longer runs, resume its session and check status.

**Withdrawing an exception.** When the original mandate can be met, the proposing main session can use `review_loop` → `withdraw` in the same checkout with the exact `tree`, `review`, `sha` and `decisionId` from `status`. Only a pending change to scope, criteria or risk is eligible. A withdrawal records its own event, not an operator answer. The review returns to `diagnosis` with the same findings, history and budget. Submit a replacement within the original mandate; edits remain held until `correction`. A stale inbox answer cannot revive a withdrawn proposal. Withdrawal cannot undo an answer or skip a technical budget hold.

**Upgrading a waiting owner.** In 0.2, dismiss the original dialog without answering and let the `decision` call finish. After upgrading, restart OMP and resume the original session in its worktree, not a fork or a new conversation. For an older proposal the plugin must find the original `decision` call paired with its matching pending result. A missing receipt, a moved or forked session, or merely seeing `status` cannot prove authorship. Leave the hold for normal arbitration if proof is unavailable. Never edit the journal to repair it.

`bun --no-install ./inbox.ts` prints a JSON array of pending decisions for a local monitor. Warnings about missing or unreadable journals go to stderr, even when the array is empty. It reads journals without opening a Git checkout or writing to them. Keep the output private. Dispatchers pass their OMP process ID, session ID and `OMP_REVIEW_DISPATCH_INSTANCE` as `OMP_REVIEW_COORDINATOR`, `OMP_REVIEW_COORDINATOR_SESSION` and `OMP_REVIEW_COORDINATOR_INSTANCE`. Keep the original values when resuming workers. This launch identity is distinct from the session mandate. The orchestrator checks `delegated` before using `coordinate` on an exact proposal. Pass the dispatch instant as `OMP_REVIEW_DISPATCH_AT` (see launch-time consent). `OMP_REVIEW_COORDINATOR_AUTONOMY` from launchers before 0.19.0 is still honored as an extra filter when present; it is no longer required.

While held, the hook admits inspection, waiting and the owner's checkpoint. Only read-only reviewer/scout dispatches are admitted during review. Shell, evaluation, writes and other tools are held in that worktree, including in extension-enabled children. Use OMP `read` on `git://` and `pr://` for diffs. The guard applies at tool dispatch, not to independent processes, already running commands or edits from another session rooted elsewhere. Do not start a review alongside edits.

## Matching and limits

The PR's blocking count against its tier limit, the bounded extension and the exit gate are the only convergence bound; the plugin keeps no per-invariant failure graph. When a head implements a plan, pass its numeric `decisionId` as `appliedDecision` on `begin`, whether on the same PR or a linked PR.

Every new linked PR of an opted-in stream must specify either `appliedDecision` or `prerequisite: true` (no correction carried over). This applies even when the predecessor is still in review. An ambiguous request starts no review.

Use one stable workstream across clones and worktrees of the same repository. Pass the predecessor PR as `from` when replacing or splitting. A new PR has a fresh tier budget but inherits the workstream’s evidence. Only refusals consume the PR budget: S one, M two, L three. Approval never resets it. A merge whose first parent was approved on this PR and whose findings do not recur is classified as an integration, not a recurrence. This does not reset the budget either.

On recurrence or at the tier limit, avoid stacking client state machines on the same invariant: prefer simplifying away the race surface, splitting, or removing it. Blocking floor: Cat A always blocks (data loss or corruption, silent disk mutation, security/ACL/isolation, unintended write, crash, broken normal flow). Cat B blocks on round 1 only (a direct violation of an explicit issue criterion on a normal path). Cat C never blocks and goes to `Known limits` with a follow-up issue and an approve verdict (fail-closed error ergonomics, extreme widths, short races with no bad write or corruption, out-of-criteria or intermediate-patch edge cases). From round 2, delta lock checks only that prior blockers are closed and that no Cat A regression appeared.

Past the tier limit and any bounded extension (`exitGate`), a within-mandate proposal offers a 3-way exit gate: ship (issue criteria met; offered only when every open finding is classified Cat B, which then goes to Known limits; final review still required), simplify (only for a `remove` or `split` plan recorded before 0.20.0; a new decision proposes a cut as a `scope` change) or stop (stop or split without approval). The gate offers no plain confirmation. Reviewers classify each blocking finding `category: "A"` or `"B"`; an unclassified finding keeps ship unavailable. Ship is not approval, authorizes no new feature edits and never counts as an applied plan (`appliedDecision`).

**Step back before another fix.** On a recurrence or at the tier limit, the owner names in `problem` why the current approach fails and where the invariant belongs, corrects there and verifies a regression case with the affected callers in `check`.

A plan fails when a later head carrying it is matched directly against the review that proposed it. The plugin rejects the same plan (ignoring case and whitespace) for that matched finding, not for an unrelated blocker; on an opted-in stream the repeat goes to the operator instead. Authorization alone is not a failure.

The first `begin` freezes the PR budget. `strict` (the budget of earlier journals and of every launched, linked or existing stream that does not say otherwise; pass it explicitly when instructions restrict or leave the budget unclear) permits one design-led correction and verification at the limit. Use `bounded` when the explicit mandate and repository both allow it; a new standalone manual stream that omits `budget` gets it. Without the session mandate it permits one more technical correction after a fresh diagnosis, decided by the operator for a supervised worker. With the session mandate the coordinator decides that extension; past it the operator holds the exit gate. For decision fields and classification see the [procedure](skills/review-loop/SKILL.md).

Matching uses one specific operation, invariant or causal mechanism. Exact normalized fields match locally. For remaining findings, the extension sends compact cards and PR/commit references to the session's configured model, not the full review or chat. This consumes model resources. A match must cite actual earlier and current findings. Invalid output leaves corrections held. Model judgments can be wrong: inspect the cited pair before choosing a design. The operator can stop a mistaken or abandoned review.

## Local data contract

The operator owns the journals; the plugin maintains them. `~/.local/state/omp-review-loop/` (override: `OMP_REVIEW_LOOP_DIR`, a dedicated operator-owned private directory) holds append-only SQLite journals and a shared local `orchestrators.sqlite`. All clones of the same GitHub repository in that directory share PR numbers, workstreams, evidence, budgets and pending holds. Only the owning checkout can continue a pending review. A new clone does not inherit the original session's authority. Nothing synchronizes between machines.

The first review of a GitHub clone needs `gh` access to its repository. The numeric GitHub ID survives renames. A UUID in the common Git directory follows a move, is shared by linked worktrees and lets a known clone continue offline. A repository without a remote uses its local UUID. A conflicting identity or unknown GitHub clone offline cannot start a separate history. Keep clone markers and the complete private state directory when restoring. Never copy a marker into a new clone.

A review begins in one checkout. That checkout keeps its own UUID in its Git admin directory (`omp-review-loop.checkout`), separate from the clone UUID. The token, not the worktree path or `worktrees/<name>`, owns the review. It follows `git worktree move` and a directory rename, and is deleted with the admin directory on `git worktree remove`. Adding another worktree with the same name does not inherit the review: status there shows none, and a verdict on the old review is refused. A checkout that has never started a review has no token and owns none. Status, the pane and identity reads never create the token.

Pending decisions stay on the journal. After a move, inbox answers, coordinator replies and revocations still reach the hold, and status in the moved checkout still shows it. If another repository now occupies the old path, it sees nothing and is never written through. Session authority stays with the original session; a move does not transfer it.

Journals record worktree path, time, PR, workstream, predecessor, tier, commit, compact blocking facts, comparisons, first denied tool per review, decisions, withdrawals and operator actions. New explicit grants and dispatches, including strict launches, record a hashed stable orchestrator session identity and launch fingerprint; raw session IDs are not stored. Never submit code, raw reports, credentials or personal data.

`omp-review-loop` maintains the operator's shared `decisions.sqlite` in the same private directory. It records the mapping from a stable number to a journal, entry and timestamp; dossiers, comments and permissions stay in their original journals. Keep this file with the journals when backing up or restoring local state. Removing it loses the numbering. The Tern widget requests presentation only; closing a dossier never grants permission.

A typed number is local to the current directory and backup. After restoring or moving state, check `/review-loop history` before relying on an old number. Clickable links and widget requests also identify the original proposal; a mismatched link is rejected. If numbering is unavailable, `/review-loop history` still lists readable dossiers, including closed responses and comments. Entries without an assigned number appear as “Sans numéro”. `/review-loop inbox` lists pending decisions only.

Data stays until the operator removes it. To retire a journal, close all associated sessions, then archive or remove its database with operator approval. Losing the database loses both history and outstanding holds. An absent indexed journal is reported as unavailable: the index cannot distinguish an archive from accidental loss. It does not block decisions or grant recovery in active clones. Counters describe recorded reviews and interventions, not estimated avoided corrections or coverage of unrecorded reviews.

### Assign existing journals

Before upgrading active sessions, close all writers and back up the entire state directory. Do not mix old and new writers. Older journals still appear in history. A review in an unassigned checkout, or opening a new GitHub history while a previous clone may be unassigned, requires explicit migration. Run from this plugin's directory with the operator's usual state directory.

```sh
bun migrate.ts
bun migrate.ts /private/plan.json
```

The first command lists unassigned journals with the review ID, tree, PR, stream, commit and links. Keep this inventory private. Verify each review against its original repository and commit. Neither PR numbers, remote names nor a time cutoff establish ownership. Write one plan per journal; `journal` is the exact hash from the inventory. Example:

```json
{
  "journal": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "groups": [
    { "repository": "github:1001", "reviews": [1, 8] },
    { "repository": "github:2002", "reviews": [4, 12], "checkouts": ["/work/widget"] }
  ]
}
```

Assign each **review ID** exactly once. List only original worktree roots verified to own those reviews, including every pending hold. For a local-only clone use `"repository": "local"` and its original checkout(s). Leave unavailable historical checkouts out; their evidence stays readable without giving another checkout control. Conflicting links, unknown reviews or an existing separate journal for the same repository require reconciliation; no automatic merge.

If the clone directory moved before migration, do not pass the new path alone. Map the recorded tree to the current canonical root: `{ "tree": "/work/widget-renamed", "original": "/work/widget" }`. The preview lists that mapping. Changing it, or the rest of the plan, invalidates the digest. The tool does not search for a moved clone. A comparison that cites a blocker assigned to another repository in the same plan is kept as recorded; it does not move that review or its hold.

An empty `repositories.sqlite` (no tables) is not a route: preview again after a crash that created the file before its schema. An index that has some other schema and no `routes` table is refused; do not delete it to force a retry.

The second command previews the partition and prints a digest. After explicit operator approval of this exact preview, apply once:

```sh
bun migrate.ts /private/plan.json --confirm DIGEST
```

The transaction adds assignments and repository routes (`repositories.sqlite`). It does not move or renumber entries. A changed journal requires a new preview. Restart with the new plugin, verify `/review-loop history` and `/review-loop status` in the owning checkout, then resume with the original predecessor, decision receipt and budget.

A second legacy journal for a repository that already has a route is not merged. Preview `bun migrate.ts --defer /private/plan.json`, then confirm the digest. The plan names that journal, the repository, every review ID in the file, and a checkout of that repository for every recorded tree; that mapping is part of the digest. A vanished worktree needs an explicit `{ "tree", "original" }` mapping, otherwise deferral is refused until #1175. Confirmation records the attachment only in `repositories.sqlite`; the deferred file is not modified. Its PR numbers, workstreams and predecessors are paused in every clone until a later consolidation. A new repository, and any other PR or workstream, can start. History and `D` numbers in the deferred file stay readable. Pending items there are not actionable, and a write to that file is refused. A mixed journal that also contains another repository is refused. A changed journal, the routed journal, or the route row invalidates the digest.

When a local-only repository gains a GitHub origin, preview `bun migrate.ts --adopt /work/widget`. Verify the numeric ID and listed reviews, then repeat with `--confirm DIGEST` after approval. This links the existing local history to GitHub without resetting constraints. It refuses to overwrite a separate GitHub history.
