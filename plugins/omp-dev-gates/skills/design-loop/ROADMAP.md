# Roadmap and slices

Start with **Draft [reference] · [target]** followed immediately by the outcome map. This is the entire opening, including on revision. Give a changed proposal a fresh reference; keep local IDs stable. Use the brief and governing sources, not a previously generated list, as the baseline.

## Map outcomes first

Give each epic one row: **consumer outcome · actual prerequisites and why · invariants · exclusions · what would prove the integrated result**. Mark the active epic. Order of presentation is not a dependency. Trace prerequisites back to their sources and flag circular or unknown ones. Leave later choices open without inventing requirements or detailing later issues unless explicitly requested. If an active commitment is unsettled, keep the map and use the decision note for that choice before finalizing slices.

## Detail the active epic

Name its target and list its agreed acceptance criteria with IDs. Preserve these even when a draft omits the corresponding work. Reuse an existing spec by reference.

- Give each proposed child a local ID, **one demonstrable result**, scope, responsibilities at the consumer interface, target, proposed tier with its basis, parent criterion IDs and an observable acceptance check (inputs, method, expected observation). State shared facts once. A slice must be demonstrable without its successors.
- Apply the project's sizing rubric to each slice. Split XL into smaller end-to-end results and check coverage again. If the rubric is missing, identify that gap; mark estimates provisional. Keep research and decisions outside the delivery set. Include shared mechanics in the first behavior that needs them, not in a setup ticket by default.
- Show proposed parent links separately from blocking links. For each blocker name the result consumed and why the dependent cannot be implemented or proved without it. Drop ordering preferences. Distinguish external prerequisites from sibling edges. If the tracker was not inspected, say **native graph unknown**: neither existence nor absence follows from the brief. Changes to a sketch affect only the proposal, not existing tickets.
- Apply the shared epic checks in `SKILL.md`. Freeze the supplied input rows, values and boundaries before proposing or revising the joint plan. If two explanations fit the output, keep the reason check incomplete until its source is established. Adding a record to separate the explanations would change the experiment. Include the portable joint plan in each revision so a fresh session can read it without the previous draft.

## One review

After the map give only the active scope and decisions, breakdown, proposed tracker changes and product effects, exclusions, risks, **Expected checks** and **Evidence** from `SKILL.md`. Show each fact once and cite shared checks by ID. Include missing facts only where they affect the plan, with their verification method. For a brief without reports, the entire **Evidence** field is the returned `evidence` JSON.

If complete, ask one question: **Keep this exact draft [reference] or revise it?** Reuse approval only for an unchanged plan. Neither a sound graph nor design approval publishes anything or grants implementation rights. Stop at the proposal.
