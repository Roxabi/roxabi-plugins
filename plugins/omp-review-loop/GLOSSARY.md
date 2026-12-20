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

**Coordinator**: The dispatching session responsible for delegated technical decisions on supervised work. It cannot change the mandate.

**Technical delegation**: The operator's authorization for an orchestrator to arbitrate technical decisions within the original mandate. It covers one PR or the orchestrator's blocks, and never authorizes approval or merge.

**Block delegation**: A technical delegation covering current and future blocks launched by one orchestrator, across clones. An explicit PR grant or revocation overrides it for that PR.

**Session autonomy**: Explicit, revocable consent for the orchestrator to decide structural plans and the single extension on new bounded workstreams. Past the extension the operator holds the exit gate. A restart requires confirmation. A new grant does not restore revoked work.

**Reactivation**: The operator's confirmed restoration of recoverable technical delegations in the restored orchestrator session. It does not answer a pending decision.

**Arbitration chain**: Two or more technical holds on the same PR since its last favorable verdict or stop. It signals a repeated interruption, not by itself a design flaw.

**Analysis request**: A coordinator's request for the owner to examine architecture and code smells before a technical decision. It leaves the proposal unanswered and edits paused.

**Proposal**: A design decision submitted for arbitration. A local correction that required no arbitration is not a proposal. Histories from before 0.18.0 may also list proposals an independent judge confirmed in standalone OMP.

**Decision reference**: The operator-visible number of a proposal, `D001`, `D002`, ... `D1000`, without hyphen. Numbers increase across all clones of the machine, are never reused or reassigned, and open nothing by themselves.

**Decision registry**: The shared index of references, outside every repository, mapping each reference to its journal and proposal. It holds no notes and never authorizes an answer. A reference whose journal entry no longer matches is stale and designates nothing.

**Decision history**: Every proposal with its outcome, newest first: pending, confirmed, kept, stopped, revised, analyzed, withdrawn or replaced. A reply answers only the proposal current on its review when it arrives; a later reply never rewrites an answered one. An exit choice replaces the generic confirmed or stopped label: ship, simplify or stop.

**Blocking floor**: What may block a review. Cat A always blocks, on any round: data loss or corruption, silent disk mutation, security/ACL/isolation failure, unintended write, crash, or broken normal flow. Cat B blocks on round 1 only: a direct violation of an explicit issue criterion on a normal path. Cat C never blocks: fail-closed error ergonomics, extreme widths, short races with no bad write or corruption, and out-of-criteria or intermediate-patch edge cases. Cat C goes to Known limits and a follow-up issue; the verdict is approve.

**Delta lock**: From round 2, a review checks only that prior blockers are closed and that no Cat A regression appeared. It does not re-audit the full diff or turn a prior patch into a new criterion.

**Known limits**: Accepted non-blocking findings, recorded with a follow-up issue. They do not approve a merge.

**Exit gate**: When blocks exceed the tier limit (after the single extension of a bounded budget) and the proposal stays inside the mandate, the operator chooses ship, simplify or stop instead of authorizing another local correction; it offers no plain confirmation. Ship requires met issue criteria and every open finding classified Cat B (an unclassified or Cat A finding keeps it unavailable): it classifies the remaining findings as Known limits, never counts as an applied plan and still requires a final approve verdict, which blocks on any open Cat A. Simplify is offered only for a `remove` or `split` plan and authorizes that cut. Stop ends or splits the PR without approval. A missing exit on an older reply keeps the historical label.
