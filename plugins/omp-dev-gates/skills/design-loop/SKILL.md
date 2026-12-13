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

## Handle a design decision

For each choice, sketch a correct result for the baseline and for each alternative. The baseline describes today, not a selected option.

- **Shared draft:** Try each proposed check against those results. Keep it only if it passes for all of them. When membership varies, check the guaranteed items by identity. Scope expected values to those items, not the entire output.
- **Pending decision:** Identify differences in responsibilities, criteria and proof. For example, if one option adds a category, the total count, allowed categories and checks on the extra items all depend on the choice. A decision is not a deliverable.

Give each proposal a short reference, fresh on replacement. Handle each reply independently:

| Reply | Update the draft |
|---|---|
| Deferred | Show what stays usable and what waits. Leave the choice open without repeating the question or selecting a default. |
| To a replaced proposal | For that reply, report only the two references and disposition: neither is settled by this answer; the current draft, checks and other decisions stand unchanged. Stop processing that reply without reconstructing the alternatives. |
| Ambiguous target | Clarify only which proposal the reply concerns. |
| Matches the exact proposal still current for this choice | Apply the selected option to criteria, exclusions, responsibilities and expected evidence together. Reassess dependent choices. Preserve unrelated answers and checks. |

## Derive checks from commitments

For each obligation, identify **which items** the source covers and **which property** it requires. Use that exact rule in the check. For inclusions and exclusions, use the authoritative classification and match by identity. A trait shared by the examples is not a classification rule. Reject a check if it could fail a conforming result.

Observe the promised behavior where the consumer first sees it, before downstream processing can hide a failure. The consumer's own behavior is in scope only if required. For per-item promises compare each item with its own reference. Include one counterexample a weaker check would miss, such as offsetting errors hidden by an unchanged total. Exercise exclusions with a known excluded item.

## Return one in-session draft

Use the format matching the current state. On follow-up, show only the changes and what stays usable. In either format, separate missing facts from decisions. A proposed check is a prediction, even when explaining a recommendation. Mark it unverified unless supplied evidence identifies the result, source, method and covered state.

### Open or deferred choice → decision note

Use these two blocks instead of an acceptance table:

- **Usable now** — name the outcome, target, sources, consumer and unaffected responsibilities. Give the shared criteria as short bullets: state and reference → check → expected observation. Include only checks that work unchanged across options.
- **Needs a decision** — one item per choice, with its reference. Contrast today's commitment with the alternative, including consequences and conditional checks for each. Leave deferred choices marked as such.

For each independent open choice, ask: **[reference] Keep the current promise, adopt the proposed change, or defer?** Name the actual options and recommend one with a reason. The operator can choose a new design before its implementation exists. If a fact is missing, say what would establish it; only the operator can defer a decision. A choice of method alone needs no question. Stop at the note.

### Settled outcome → acceptance plan

**Draft —** outcome for the consumer, target and explicit exclusions.
**Basis —** authoritative sources and what is actually known today.
**Proposed responsibilities —** affected modules, their roles and what crosses the consumer interface.

| Criterion / invariant | State and reference | Method | Expected observation |
|---|---|---|---|

Use one sentence per line and one short row per obligation. State shared inputs once. Put examples inside their checks. Name any remaining factual gaps and the status of the evidence. Check both directions: every commitment has a witness and each criterion traces to a commitment. Stop at the plan.
