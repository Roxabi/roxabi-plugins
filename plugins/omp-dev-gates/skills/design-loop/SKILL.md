---
name: design-loop
description: "Frame a settled or incomplete request as a verifiable draft. Ask only about choices that change the current outcome. Planning only."
version: "0.2.0"
---

# Design loop

Work read-only in the operator's language. A design answer changes only the in-session draft. Neither the answer nor the draft authorizes edits, execution of proposed checks, publication or delivery. Stop before any of those actions.

## Separate facts, methods and decisions

Identify the active outcome, consumer and target. Reuse the project's vocabulary, existing spec and settled decisions. Read the governing sources and the interface the consumer uses. Cite the source of each constraint and distinguish requirements from observed behavior. No external method or workflow history is required.

Compare what holds today with **each change under consideration now**:

| What is unresolved? | Who resolves it? |
|---|---|
| A fact about the current contract | Look it up. If sources conflict or are incomplete, name the gap and affected criterion. A preference cannot establish a fact. |
| A way to meet an unchanged commitment | Choose it yourself. Internal simplifications and hypothetical test inputs, including extra counterexamples, need no approval. |
| A change to an agreed outcome, criterion, module responsibility, consumed interface, dependency, data commitment or accepted risk | Ask the operator. An existing rule tells you what would change, **not** whether to change it. Even a tentative alternative to that rule needs a decision now if it affects the active outcome. |
| A choice confined to a later outcome | Set it aside. |

Reuse an explicit answer to the same current choice. If no decision remains, skip the interview.

## Build the baseline, then change one commitment at a time

Start with a check for **every** agreed obligation, including exclusions and data lifecycle. Use the same baseline for a decision note and an acceptance plan. Naming a rule or its owner is not a check.

Define each option as the smallest requested change to the baseline. List what changes and what stays fixed **before** describing consequences. Require a source or explicit proposal for each change. A possible implementation is not part of the proposal.

For a responsibility transfer, use this decision form:

**Owner:** current → proposed. **Fixed:** execution point, handoff, output, exclusions and consumer checks. **Check:** verify the new owner performs the step and run the same checks at the same boundary.

This holds even when the new owner is also the downstream consumer: owning an upstream step does not move it after consumption. Leave unspecified mechanics open. If the brief also proposes a different boundary, give that change its own question. Never apply an ownership answer to it.

Partition the checks once, before writing the draft. The baseline is one option, not the shared plan.

1. **Conditional:** Compare correct results under each option. If the check or its expected observation differs, put both versions under the decision only. For example, changing membership makes exclusions, the exact set and the total count conditional.
2. **Shared:** Carry every remaining check forward with its state, method and expected observation. A shared check must pass for a correct result under **every** option. For mixed cases, split out what still holds: each guaranteed item can be checked by identity without fixing the entire set.

Give each proposal a short reference, fresh on replacement. Handle each reply independently:

| Reply | Update the draft |
|---|---|
| Deferred | Retain the shared checks and identify what waits. Leave the choice open without repeating the question or selecting a default. |
| To a replaced proposal | For that reply, report only the two references and disposition: neither is settled by this answer; the current draft, checks and other decisions stand unchanged. Stop processing that reply without reconstructing the alternatives. |
| Ambiguous target | Clarify only which proposal the reply concerns. |
| Matches the exact proposal still current for this choice | Merge the selected changes into the shared plan. Update affected criteria, exclusions, responsibilities and evidence together. Preserve unrelated answers and checks. Reassess dependent choices. |

## Derive checks from commitments

For each obligation, identify **which items** the source covers and **which property** it requires. Use that exact rule in the check. For inclusions and exclusions, use the authoritative classification and match by identity. A trait shared by the examples is not a classification rule. Reject a check if it could fail a conforming result.

Check each promise where it becomes observable: output at the consumer handoff, a lifecycle constraint at its specified event. Describe downstream behavior only as established by the sources. The consumer's own behavior is in scope only if required. For per-item promises compare each item with its own reference. Include one counterexample a weaker check would miss, such as offsetting errors hidden by an unchanged total. Exercise exclusions with a known excluded item.

## Return one in-session draft

Use the format matching the current state. On follow-up, retain checks explicitly or refer to their earlier rows by name. In both formats, account for every baseline obligation with a shared check, a conditional check or an explicit replacement by a current decision. Check that every proposed criterion traces back to a commitment.

Separate missing facts from decisions. A proposed check is a prediction, even when explaining a recommendation. Mark it unverified unless supplied evidence identifies the result, source, method and covered state.

### Open or deferred choice → decision note

Use these two blocks instead of an acceptance table:

- **Needs a decision** — one item per choice, with its reference. Contrast today's commitment with the alternative, including consequences and conditional checks for each. Leave deferred choices marked as such. A decision is not a deliverable.
- **Usable now** — name the outcome, target, sources, consumer and unaffected responsibilities. Give every shared check as a short bullet: state and reference → method → expected observation. Exclude the conditional checks above.

For each independent open choice, ask: **[reference] Keep the current promise, adopt the proposed change, or defer?** Name the actual options and recommend one with a reason. The operator can choose a new design before its implementation exists. If a fact is missing, say what would establish it; only the operator can defer a decision. A choice of method alone needs no question. Stop at the note.

### Settled outcome → acceptance plan

**Draft —** outcome for the consumer, target and explicit exclusions.
**Basis —** authoritative sources and what is actually known today.
**Proposed responsibilities —** affected modules, their roles and what crosses the consumer interface.

| Criterion / invariant | State and reference | Method | Expected observation |
|---|---|---|---|

Use one sentence per line and one short row per obligation. State shared inputs once. Put examples inside their checks. Name any remaining factual gaps and the status of the evidence. Stop at the plan.
