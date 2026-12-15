# Review loop

## Language

**Workstream**: One continuing objective, including its split or replacement PRs. A shared product name is not an objective.

**Review**: The consolidated verdict of all required reviewers on one PR and one exact candidate commit. A finding is a blocking observation under the criteria in force for that review.

**Family**: Findings linked by a specific violated invariant, faulty operation or causal mechanism. A different symptom can belong to the same family.

**Recurrence**: A family already blocked a different commit in this workstream. Several reviewers of the same candidate do not establish recurrence.

**Design decision**: The violated invariant, the assumption that breaks it and the chosen redesign, removal or split.

**Mandate**: The agreed scope, acceptance criteria and accepted risk. Only the operator can change them.

**Withdrawal**: The proposing session abandons an unanswered exception and returns to diagnosis under the same mandate and correction limits. It is not an operator decision.

**Extension**: One additional correction and delta review based on a design decision within the mandate. The first review fixes how many extensions a PR allows. A further refusal requires operator arbitration.

**Coordinator**: The dispatching process entrusted with the final technical extension of a bounded review. It cannot change the mandate.

**Technical delegation**: The operator's authorization for an orchestrator to arbitrate technical decisions within the original mandate. It covers one PR or the orchestrator's blocks, and never authorizes approval or merge.

**Block delegation**: A technical delegation covering current and future blocks launched by one orchestrator, across clones. An explicit PR grant or revocation overrides it for that PR.

**Reactivation**: The operator's confirmed restoration of recoverable technical delegations in the restored orchestrator session. It does not answer a pending decision.

**Arbitration chain**: Two or more technical holds on the same PR since its last favorable verdict or stop. It signals a repeated interruption, not by itself a design flaw.

**Analysis request**: A coordinator's request for the owner to examine architecture and code smells before a technical decision. It leaves the proposal unanswered and edits paused.
