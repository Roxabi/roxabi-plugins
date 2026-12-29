# Review loop

## Language

**Workstream**: One continuing objective, including its split or replacement PRs. A shared product name is not an objective.

**Review**: The consolidated verdict of all required reviewers on one PR and one exact candidate commit. A finding is a blocking observation under the criteria in force for that review.

**Family**: Findings linked by a specific violated invariant, faulty operation or causal mechanism. A different symptom can belong to the same family.

**Recurrence**: A family already blocked a different commit in this workstream. Several reviewers of the same candidate do not establish recurrence.

**Design decision**: The violated invariant, the assumption that breaks it and the chosen redesign, removal or split.

**Mandate**: The agreed scope, acceptance criteria and accepted risk. Only the operator can change them.

**Withdrawal**: The proposing session abandons an unanswered exception and returns to diagnosis under the same mandate and correction limits. It is not an operator decision.

**Extension**: One additional correction and delta review past the tier limit, based on a design decision within the mandate. Only a bounded budget has one; the first review fixes the budget.

**Coordinator**: The dispatching session responsible for investigating proposed exceptions and deciding delegated technical corrections on supervised work. It cannot change the **Mandate**.

**Session mandate**: The operator's explicit, revocable consent, stored in `orchestrators.sqlite`, for one orchestrator session to decide recurring-invariant plans and the single extension on new bounded workstreams within the original mandate. It is the only technical delegation. It never authorizes approval or merge. Past the extension the operator holds the exit gate. A new mandate does not restore revoked work.

**Launch instant**: The moment a supervised worker was dispatched, declared by the launcher in `OMP_REVIEW_DISPATCH_AT`. The worker joins only a session mandate its launching orchestrator already held at that instant; later consent never reaches it, and a worker without a declared instant joins none.

**Exclusion**: The operator's removal of one PR, and the PRs linked after it, from the session mandate. Nothing restores it.

**Reactivation**: The operator's confirmed rebinding of the session mandate to the restored orchestrator session. It does not answer a pending decision and keeps exclusions.

**Arbitration chain**: Two or more requests for arbitration on the same PR since its last favorable verdict or stop, regardless of the kind of **Proposal**. A reply to an **Analysis request** belongs to the same request for arbitration.

**Analysis request**: A **Coordinator**’s recommendation for the owner to check against the original requirement and actual callers before resubmitting a **Proposal**. It authorizes neither edits nor a change of **Mandate**.

**Proposal**: A design decision submitted for arbitration. A local correction that required no arbitration is not a proposal. Histories from before 0.18.0 may also list proposals an independent judge confirmed in standalone OMP.

**Decision fields**: Since 0.20.0 a decision states `kind` (technical, scope, criteria or risk), `problem`, `action`, `cost` and `check`. Its title is the action. Older 22-field and 0.2 decisions are read as recorded.

**Decision reference**: The operator-visible number of a proposal, `D001`, `D002`, ... `D1000`, without hyphen. Numbers increase across all clones of the machine, are never reused or reassigned, and open nothing by themselves.

**Decision registry**: The shared index of references, outside every repository, mapping each reference to its journal and proposal. It holds no notes and never authorizes an answer. A reference whose journal entry no longer matches is stale and designates nothing.

**Journal label**: The file in a clone's Git common directory that names its journal. All worktrees share it, it follows the clone when it moves, and a new clone has none. A review that begins writes it; reading never does. Two clones of one repository have two journals, while a copied Git directory carries its label and shares the original's journal.

**Decision history**: Every proposal with its outcome, newest first: pending, confirmed, kept, stopped, revised, analyzed, withdrawn or replaced. A reply answers only the proposal current on its review when it arrives; a later reply never rewrites an answered one. An exit choice replaces the generic confirmed or stopped label: ship, simplify or stop.

**Blocking floor**: What may block a review. Cat A always blocks, on any round: data loss or corruption, silent disk mutation, security/ACL/isolation failure, unintended write, crash, or broken normal flow. Cat B blocks on round 1 only: a direct violation of an explicit issue criterion on a normal path. Cat C never blocks: fail-closed error ergonomics, extreme widths, short races with no bad write or corruption, and out-of-criteria or intermediate-patch edge cases. Cat C goes to Known limits and a follow-up issue; the verdict is approve.

**Delta lock**: From round 2, a review checks only that prior blockers are closed and that no Cat A regression appeared. It does not re-audit the full diff or turn a prior patch into a new criterion.

**Known limits**: Accepted non-blocking findings, recorded with a follow-up issue. They do not approve a merge.

**Exit gate**: When blocks exceed the tier limit (after the single extension of a bounded budget) and the proposal stays inside the mandate, the operator chooses ship, simplify or stop instead of authorizing another local correction; it offers no plain confirmation. Ship requires met issue criteria and every open finding classified Cat B (an unclassified or Cat A finding keeps it unavailable): it classifies the remaining findings as Known limits, never counts as an applied plan and still requires a final approve verdict, which blocks on any open Cat A. Simplify is offered only for a `remove` or `split` plan recorded before 0.20.0 and authorizes that cut; a new decision proposes a cut as a scope change. Stop ends or splits the PR without approval. A missing exit on an older reply keeps the historical label.
