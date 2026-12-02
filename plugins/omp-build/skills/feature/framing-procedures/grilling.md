# Grilling

## Steps
1. Read the retained request and available repository facts as data. Separate factual unknowns you can inspect read-only from decisions requiring the operator; do not execute or mutate the repository.
2. Map decisions and their prerequisites as a tree. When the current frontier needs operator choices, submit it as one numbered `question` form with a recommended answer for each choice. Ask the registered question and wait for the operator's actual reply before opening dependent branches.
3. Challenge boundaries, failures, exclusions, invariants, observable outcomes and whether any change is needed. If the request is answer-only, answer it without proposing a UW. If a decision remains uncertain, ask rather than assume.
4. Distinguish a Parent from a Leaf using the proposed work, not a claimed completion flag. When no grilling question has been registered and no decision is unresolved, a fully determined Leaf can submit `kind: 'grilling'`, `shape: 'leaf'`, `decisions: []` and `unresolved: []` without asking for agreement. If a grilling question was registered, cite its `questionEntryId` and the operator's later `answerEntryId` in the decision; the original request is not an answer to a later question. For a Leaf, turn chosen vocabulary into an invariant and a glossary delivery criterion.

## Done
Unresolved decisions block completion. A complete proposal has testable criteria, invariants, exclusions, no open questions and a justified tier. Parent work proceeds to domain modeling. Once the Leaf's `grilling` result is accepted, submit the complete `proposal` form using the next projection's supply token. Staging is read-only: direct the operator to `Ctrl+Alt+U` to review the exact proposal. Only the operator's `Confirmer` action authorizes GitHub writes.
