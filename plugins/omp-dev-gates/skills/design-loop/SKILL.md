---
name: design-loop
description: "Frame one settled request as an in-session draft with verifiable acceptance criteria. Use for planning only, not implementation or publication."
version: "0.1.0"
---

# Design loop

Return one **draft** in the operator's language. Work read-only: use the brief, decisions already made and relevant project sources. Do not edit files, run the proposed checks, publish, request approval or start delivery. The draft grants no authority.

## Ground the request

1. Identify the outcome, who consumes it and where it must hold. Follow the project's own rules and vocabulary. Reuse an existing spec rather than interviewing the operator again or creating a competing contract.
2. Read only what settles the affected behavior and responsibilities: for example, the governing decision and the interface used by its consumer. Cite the source of each constraint. Separate what the operator requires from what the project demonstrably does today.
3. Keep the agreed scope. If sources conflict or a material fact is missing, name the gap and the criterion it affects. Leave it open rather than inventing a default, repeating settled questions or adding hypothetical requirements. No external method or workflow history is required.

## Derive checks from commitments

For each obligation, identify **which items** the source covers and **which property** it requires. Use that exact rule in the check. For inclusions and exclusions, use the authoritative classification and match by identity. A trait shared by the examples is not a classification rule. Reject a check if it could fail a conforming result.

Observe the promised behavior where the consumer first sees it, before downstream processing can hide a failure. The consumer's own behavior is in scope only if required. For per-item promises compare each item with its own reference. Include one counterexample a weaker check would miss, such as offsetting errors hidden by an unchanged total. Exercise exclusions with a known excluded item.

## Return the draft

Keep analysis, source summaries and setup steps out of the reply. Use the compact form below in the operator's language. Fill each prose line with one sentence. Give each obligation one row; examples and checks belong inside it, not in extra rows. If the state is shared, name it once above the table.

**Draft —** outcome for the consumer, target and explicit exclusions.
**Basis —** authoritative sources and what is actually known today.
**Proposed responsibilities —** affected modules, their roles and what crosses the consumer interface.

| Criterion / invariant | State and reference | Method | Expected observation |
|---|---|---|---|

**Open points —** only missing facts that affect these checks.
**Evidence —** unverified unless supplied evidence identifies the result, source, method and covered state. Predictions are not results.

Silently check that each commitment has a witness and each criterion traces to a commitment. Stop at the draft.
