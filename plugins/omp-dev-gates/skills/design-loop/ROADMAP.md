# Roadmap and slices

Return one proposal in the operator's language. Give the draft a reference. Keep local IDs stable across revisions, but give a changed proposal a fresh reference. Use the brief and governing sources, not a previously generated list, as the baseline.

## Map outcomes first

Give each epic one row: **consumer outcome · actual prerequisites and why · invariants · exclusions · what would prove the integrated result**. Mark the active epic. Order of presentation is not a dependency. Trace prerequisites back to their sources and flag circular or unknown ones. Leave later choices open without inventing requirements or detailing later issues unless explicitly requested. If an active commitment is unsettled, keep the map and use the decision note for that choice before finalizing slices.

## Detail the active epic

Name its target and list its agreed acceptance criteria with IDs. Preserve these even when a draft omits the corresponding work. Reuse an existing spec by reference.

- Give each proposed child a local ID, **one demonstrable result**, scope, responsibilities at the consumer interface, target, proposed tier with its basis, parent criterion IDs and an observable acceptance check (state, method, expected observation). State shared facts once. A slice must be demonstrable without its successors.
- Apply the project's sizing rubric to each slice. Split XL into smaller end-to-end results and check coverage again. If the rubric is missing, identify that gap; mark estimates provisional. Keep research and decisions outside the delivery set. Include shared mechanics in the first behavior that needs them, not in a setup ticket by default.
- Show proposed parent links separately from blocking links. For each blocker name the result consumed and why the dependent cannot be implemented or proved without it. Drop ordering preferences. Distinguish external prerequisites from sibling edges. If the tracker was not inspected, say **native graph unknown**: neither existence nor absence follows from the brief. Changes to a sketch affect only the proposal, not existing tickets.
- Design **one joint witness** on the integrated target. Trace each parent criterion to its contributing slices and the observation that checks it in that same case. Include inputs, expected inclusions and exclusions, and per-item comparisons where promised. Passing the children separately cannot establish this result.

## Inspect the exact draft

Call `inspect_slices` for each candidate, including revisions. When evaluating a supplied draft, inspect it **as given** before suggesting repairs. Pass:

- `criteria`: all active parent criterion IDs from the spec, including any without a slice.
- `slices`: each `{id, covers, blockedBy}`. Use only criterion IDs actually addressed and direct sibling prerequisite IDs. Use `[]` for none. Membership in the epic is not a blocker.
- `joint`: only the criterion IDs actually checked by the joint witness.

Report `initial` as independent **within the draft**, qualified by outside prerequisites, unresolved decisions or conflicting work. It is not a live frontier. Explain `uncovered`, `missingJoint`, `untraced`, any invalid reference or a `cycle` (each ID waits for the next). Any such defect makes the draft **incomplete**, even with independent work. Name the smallest repair; keep the diagnosis separate from a corrected version. Recheck after changes. If inspection is unavailable, state what remains unverified. A clean structure cannot establish that the slices or evidence mean what their IDs claim: compare them to the brief.

## One review

Present the map, active scope, breakdown, proposed tracker changes and product effects, exclusions, risks and expected proof together. Keep it short: show each fact once and cite shared checks by ID. Report missing facts with their verification method, not as choices for the operator.

If complete, ask one question: **Keep this exact draft [reference] or revise it?** Reuse approval only for an unchanged plan. Neither a sound graph nor design approval publishes anything or grants implementation rights. Stop at the proposal.
