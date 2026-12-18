# Review loop

## Language

**Workstream**: One continuing objective, including its split or replacement PRs. A shared product name is not an objective.

**Review**: The consolidated verdict of all required reviewers on one PR and one exact candidate commit. A finding is a blocking observation under the criteria in force for that review.

**Family**: Findings linked by a specific violated invariant, faulty operation or causal mechanism. A different symptom can belong to the same family.

**Recurrence**: A family already blocked a different commit in this workstream. Several reviewers of the same candidate do not establish recurrence.

**Design decision**: The violated invariant, the assumption that breaks it and the chosen redesign, removal or split.

**Convergence**: Evidence that a correction closes the broken invariant. A structural attempt fails when review of a different commit after the correction still finds that invariant broken. A shared surface alone does not establish this.

**Mandate**: The agreed scope, acceptance criteria and accepted risk. Only the operator can change them.

**Withdrawal**: The proposing session abandons an unanswered exception and returns to diagnosis under the same mandate and correction limits. It is not an operator decision.

**Extension**: One additional correction and delta review based on a design decision within the mandate. The first review fixes whether the PR uses a numeric limit or evidence of convergence.

**Coordinator**: The dispatching session responsible for delegated technical decisions on supervised work. It cannot change the mandate.

**Technical delegation**: The operator's authorization for an orchestrator to arbitrate technical decisions within the original mandate. It covers one PR or the orchestrator's blocks, and never authorizes approval or merge.

**Block delegation**: A technical delegation covering current and future blocks launched by one orchestrator, across clones. An explicit PR grant or revocation overrides it for that PR.

**Session autonomy**: Explicit, revocable consent to continue technical corrections on new bounded workstreams while each affected obligation is converging. A restart requires confirmation. A new grant does not restore revoked work.

**Independent advice**: A separate assessment of the findings and plan, without the proposing agent's conversation or an ability to edit. It cannot approve a PR. An unresolved assessment requires the operator.

**Reactivation**: The operator's confirmed restoration of recoverable technical delegations in the restored orchestrator session. It does not answer a pending decision.

**Arbitration chain**: Two or more technical holds on the same PR since its last favorable verdict or stop. It signals a repeated interruption, not by itself a design flaw.

**Analysis request**: A coordinator's request for the owner to examine architecture and code smells before a technical decision. It leaves the proposal unanswered and edits paused.

**Proposal**: A design decision submitted for arbitration, including one decided independently in standalone OMP. A local correction that required no arbitration is not a proposal.

**Decision reference**: The operator-visible number of a proposal, `D001`, `D002`, ... `D1000`, without hyphen. Numbers increase across all clones of the machine, are never reused or reassigned, and open nothing by themselves.

**Decision registry**: The shared index of references, outside every repository, mapping each reference to its journal and proposal. It holds no notes and never authorizes an answer. A reference whose journal entry no longer matches is stale and designates nothing.

**Decision history**: Every proposal with its outcome, newest first: pending, confirmed, kept, stopped, revised, analyzed, withdrawn or replaced. A reply answers only the proposal current on its review when it arrives; a later reply never rewrites an answered one.
