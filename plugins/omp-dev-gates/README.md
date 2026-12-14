# omp-dev-gates

Use [design-loop](skills/design-loop/SKILL.md) to turn a settled or incomplete request into a proposal you can assess in the current OMP session. It needs no `omp-build` installation, workflow record or third-party skills.

## Install

```sh
omp plugin marketplace add Roxabi/roxabi-plugins
omp plugin install omp-dev-gates@roxabi-marketplace
```

For local development, use `omp plugin link ./plugins/omp-dev-gates` from the checkout instead. Restart OMP, then invoke the skill with the brief or refer to decisions already in the session.

## Read a design report

The agent proposes checks and identifies records. OMP delivers the checked report itself as the next completed answer, not another summary. Streaming clients may show the short draft reference first. A new request, an intervening tool result or a failed inspection breaks that association. Omit `report` on any inspection for data only.

The plan lists the observations to obtain. `execution: unknown` says nothing about whether someone ran a check. A missing report is not a recorded skip. For example, a skip on B41 stays beside its original source; it does not describe B42. The agent selects the sources. The plugin quotes selected records, labels separately supplied text as unverified and does not judge its truth.

## Inspect an existing issue

```text
/skill:design-loop Is #42 ready to hand off? What work already exists?
```

Use `OWNER/REPO#42` or a `https://github.com/OWNER/REPO/issues/42` URL to name the repository explicitly. For `42` or `#42`, inspection tries `GITHUB_REPO`, then the top-level `github_repo` in the checkout's `.dev/dev-core.yml`, then an unambiguous GitHub `origin`. A pin must be a single `OWNER/REPO` value. An invalid or duplicate pin stops shorthand inspection instead of falling back to another repository.

For an SSH checkout, configure the repository or use an explicit reference. Inspection never runs SSH to resolve the host: evaluating its configuration can execute local commands. When an SSH client is on `PATH`, the origin cannot establish local branch ownership. Without a client, literal GitHub SSH URLs (including `ssh.github.com:443`) work like HTTPS. Aliases never establish ownership.

Issue inspection needs `gh` authenticated for GitHub.com and read access to the project. Framing a brief does not.

`inspect_issue` takes `{"issue":"OWNER/REPO#42"}`. It reads GitHub's native issue, labels, parent, child count, dependency counts and visible blockers. It reports linked branches and PRs (including drafts and merged PRs) separately from cross-references. Local branch hints match a path segment starting with the issue number, such as `feat/42-export`, only when `origin` matches. A name match alone does not establish ownership.

The result includes the issue URL, body, update time, comments and read limits. It covers the first 100 entries per relation and 20 comments visible to the caller. A partial page or field error retains visible facts and reports the gap. A missing blocker read cannot establish clear dependencies. Restore access and inspect again; no label, local phase or cached verdict needs resetting.

`workEvidence` summarizes the strongest visible reference: `linked` for a native PR or branch, `lead` for a mentioned PR or matching local branch name, otherwise `unknown`. A local lookup can be unavailable (`localBranchHints: null`) or find no numbered name (`[]`). Neither rules out work on a branch like `wip/export`. Check for unlinked work before starting. A missing acceptance result does not tell you whether anyone ran the check.

A ready leaf needs no second interview, even if its work history is unknown. It still needs a separate delivery mandate. A linked merge identifies integration, not deployment.

For a handoff, `design-loop` calls `inspect_issue` again with `report`, including the first read's `observation`, the assessment, expected checks, authority and selected record URLs. The new read must match that observation. If a PR head, comment or dependency changed, reassess against a fresh inspection. A URL absent from that read supplies no result.

## Resume an existing epic

```text
/skill:design-loop Compare Acme/Books#42 with this brief: the staging CSV must select invoices by date, keep each amount and total the selected rows. What is missing? Keep existing work.
```

Start in a fresh session with the epic reference and the current brief. Include known issue references, especially for work not yet attached to the epic. `inspect_issue` distinguishes native `children`, `mentionedIssues`, incoming `blockers` and outgoing `dependents`. A result missing from the epic may already exist as a dependent of another slice. The skill inspects those candidates by URL before proposing new work. A partial outgoing list (`dependentsComplete: false`) cannot establish absence. It does not change whether the issue itself is blocked.

The result is one proposed change list. For example, keep the filter, resume the amount issue's linked draft, and add just the missing prerequisite to the summary. `dependencies: blocked` alone cannot say which links are missing: `blockersComplete` reports whether the full incoming list was verified. `childrenComplete` and `parentKnown` qualify membership the same way. An incomplete read or ambiguous match leaves a gap, not a reason to create a duplicate.

Ask again after a tracker change. When the observed plan matches, the proposal contains no writes, even if some work is still blocked or the joint check hasn't run. The comparison covers the inspected epic and identified candidates, not an exhaustive repository search.

A closed prerequisite clears that dependency only. If the epic includes the final day and the filter draft excludes it, keep the draft but hold the filter and its dependent total for a decision. The independent amount check still stands.

A filter can have **zero open prerequisites** but one invisible closed prerequisite. The filter's linked draft survives. The plan still needs a check for amounts, but a new amount issue and links to it are withheld: the invisible prerequisite could already cover that work. After access returns, the proposal either reuses that issue or adds the missing slice. A verified repair between known issues can still appear during a partial read.

On each comparison `design-loop` sends the supplied declaration, proposed checks and matched work together to `inspect_delta`. It audits the declaration before qualifying the proposal, using the same rules as `inspect_slices`. The agent selects issue or comment URLs for run evidence. The tool quotes the refreshed text without assigning today’s check IDs to past results or skips. Unavailable records and separately supplied reports are marked as such. The tool does not judge the truth of a report. A matching local branch name and commit are leads, not tracker links.

To check a comparison directly, copy the `observation` values returned by `inspect_issue` into `epic`, each existing slice's `match`, and `other` for inspected nonmatches. Each `slices` entry has a local `id` and `blockedBy` list of local IDs. Omit `match` for an unmapped outcome. Put unresolved leads in `unresolved`. The tool rereads the issues and checks the classifications against current membership, references and dependencies. A changed observation needs a new comparison. `changes` lists proposed creations under the epic, attachments and prerequisite links; `withheld` and `gaps` explain what still needs investigating. These are read-only proposals, not a publication mechanism. The operator and agent still judge which issue covers which commitment.

## Plan several outcomes

```text
/skill:design-loop Plan invoice export, scheduled sending and archiving for Finance. Detail export first. The CSV must filter by invoice date and preserve each amount. The summary must sum the selected amounts. Target: staging.
```

You get one draft for review: an outcome map, proposed issues only for the active epic, their targets and tiers, and a joint acceptance check. Date selection and amount fidelity can each be demonstrated first. Checking one CSV row per selected ID tests the output cardinality; it does not require duplicate upstream records. The summary consumes both. A proposed parent link groups the issues; it does not block them. Scheduling and archiving stay at outcome level.

`inspect_slices` checks the breakdown without reading GitHub. For a proposal, give it the original criteria, slices, one reproducible `scenario`, `jointChecks` and top-level `decisions`, even for a data-only inspection. Each `jointChecks` row needs its own `id` and compares one property with a distinguishing wrong outcome on those same inputs:

```json
{
  "criteria": ["dates", "amounts", "summary"],
  "slices": [
    { "id": "filter", "covers": ["dates"], "blockedBy": [] },
    { "id": "values", "covers": ["amounts"], "blockedBy": [] },
    { "id": "total", "covers": ["summary"], "blockedBy": ["filter", "values"] }
  ],
  "scenario": {
    "target": "Staging CSV",
    "inputs": "April invoices. Ledger (date, cents): A Apr 1 10, B Apr 30 20, C May 1 40.",
    "observations": [{ "id": "csv", "source": "Export contract: CSV with invoice IDs, amounts and a final total" }]
  },
  "decisions": [],
  "jointChecks": [
    {
      "id": "range", "criterion": "dates", "source": "Brief: filter by invoice date", "rule": "Keep in-range invoices",
      "method": "Read the ID column", "observes": ["csv"], "expected": "A and B only",
      "contrast": { "rule": "Exclude the last day", "expected": "A only" }, "unresolved": []
    },
    {
      "id": "per-id", "criterion": "amounts", "source": "Brief: preserve each amount", "rule": "Match by invoice ID",
      "method": "Compare each row to the ledger", "observes": ["csv"], "expected": "A: 10, B: 20 cents",
      "contrast": { "rule": "Swap the amounts", "expected": "A: 20, B: 10 cents" }, "unresolved": []
    },
    {
      "id": "total", "criterion": "summary", "source": "Brief: sum the selected amounts", "rule": "Add the included cents",
      "method": "Read the final total", "observes": ["csv"], "expected": "30 cents",
      "contrast": { "rule": "Sum the entire ledger", "expected": "70 cents" }, "unresolved": []
    }
  ]
}
```

The initial set is `filter` and `values`. Remove the date coverage from the slice and `dates` is uncovered. Make `filter` depend on `total` and the tool returns a cycle even though `values` has no blockers.

If the brief only says “summary”, the calculation is unknown. Use `null` for the missing rule, expectation and contrast and list the open question in `unresolved`. The criterion stays in `missingJoint` even if a conditional example gives a number. Missing setup, a missing method or identical predictions also prevent qualification.

A method can only rely on what the shared run makes visible. Each `observes` ID needs an entry in `scenario.observations` with a source that guarantees access. For example, the CSV shows which IDs were selected, not why a row was excluded. If excluding by type and by sign produces the same CSV, give the reason its own check with a decision trace. Use `source: null` for the trace until access is established. The tool checks references and literal equality; the planner verifies the sources and whether predictions differ in meaning.

`checks` reports `planned` or `incomplete` for each check ID. If the date range and exclusion reason share a selection criterion, the range is still planned without the trace. The criterion remains in `missingJoint` until both checks are planned.

For a proposal, top-level `decisions` is required: use `{ "id": "D1", "affects": ["amounts", "summary"], "detail": "Net or gross? Gross changes each amount and the total; choose or defer." }` for an open net/gross choice. Decision IDs must be unique and nonempty; `affects` must be a nonempty list of active criterion IDs. Both criteria remain in `missingJoint`, even if the independent final TOTAL row position check is planned; date checks stay usable. Deferral keeps them missing. After choosing gross, remove D1, update the exact per-ID and total checks, and retain unrelated checks. A criterion returns to `joint` only when no other decision affects it and all its checks are planned; an unavailable observation still leaves a gap. Use `[]` when all decisions are resolved. Review prompts are generated for complete proposals, not entered as decisions.

For a complete draft or revision, `design-loop` adds a `report` to the proposed case. It supplies a short reference, responsibilities and exclusions; decisions stay at the top level. Each slice carries its intended `outcome`, even a single `S1` with an open decision. A roadmap also includes the epic map. Omitting `report` changes rendering, not decision qualification: the proposal result still returns `decisions`. Only a proposed case can produce this report; an audit of an earlier draft cannot. For proposals and handoffs, put separately supplied records in `suppliedRecords` or use `[]` if there are none. Neither report accepts a second summary of what ran.

### Carry the plan into another session

Paste the draft as written. `inspect_slices` returns the proposed `scenario` alongside its coverage, even when incomplete. Each revision carries the same input block, target, observation sources and check rows, including after a tracker refresh. The example above gives `joint: ["dates", "amounts", "summary"]`. Two checks for `summary` (the value and the position of the final row) can travel together under one criterion ID.

To audit what the draft claims, use a separate declaration-only inspection without `scenario`, `jointChecks` or `decisions`, with one of these inputs:

- `joint`: the draft's explicit list of criterion IDs, or `[]` for no declaration.
- `viaChecks`: when the run names check IDs, supply `run` (those IDs) and `rows` (the check table, each row with `id` and `covers` criterion IDs). The tool follows the references even if the method needs work. An unknown check ID or duplicate row needs repair.

In either case put criterion IDs with unclear links in `ambiguousJoint` instead of claiming or replacing those checks. `missingJoint` lists the remaining IDs without coverage.

`jointBasis: declared` reports what the draft claims. A revised plan qualifies the checks again with `jointChecks` and its top-level `decisions` against the current requirements. For an `inspect_delta` comparison, both belong in `report` instead; the declaration remains separate. Repair a weak contrast in the proposal without rewriting the audit.

For `jointBasis: proposed`, `evidence.required` lists each observation ID used by the checks once, including any that still lack a source. `evidence.execution` stays `unknown` even when every check is fully planned. Only a separate report establishes what happened, for the checks and revision it covers. Neither mode writes to GitHub or grants a delivery mandate.

## Frame a settled request

```text
/skill:design-loop On staging, the invoice CSV must reproduce each invoice's reference amount to the cent. Exclude credit notes. Finance imports the CSV for reconciliation.
```

The draft identifies the target, sources, responsibilities, exclusions and assumptions. Each acceptance criterion names the state and inputs to check, the method and the expected observation. For example, an exported 14.34 against a reference of 14.35 would fail even if another row offset the cent. Checking the total alone would miss that defect.

## Resolve an open decision

```text
/skill:design-loop Finance is considering adding credit notes to the same export. Use the existing date rules. We'll decide scheduled sending later.
```

If the project defines the date boundary, the draft uses it without asking. If Finance currently accepts invoices only, the skill explains how changing the file would affect that consumer, recommends an option and asks for that decision alone. You can defer it: date selection and invoice amount checks stay usable, while the credit-note criteria and checks remain conditional. The future sending schedule does not block the export.

Answer the proposal by name when several choices are in play. If a separate credit-note file replaces the proposal to change the invoice file, a late answer about the original proposal settles neither. A current answer updates only the affected criteria and checks. For example, changing who selects invoices does not change the file Finance receives. A requirement to delete the file after reconciliation keeps its own check throughout.

These are proposed checks, not test results. The skill instructs the agent to work read-only; it does not install a write guard. Neither a draft nor a design answer grants permission to change the project or tracker, publish or deliver.
