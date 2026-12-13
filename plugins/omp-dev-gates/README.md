# omp-dev-gates

Use [design-loop](skills/design-loop/SKILL.md) to turn a settled or incomplete request into a proposal you can assess in the current OMP session. It needs no `omp-build` installation, workflow record or third-party skills.

## Install

```sh
omp plugin marketplace add Roxabi/roxabi-plugins
omp plugin install omp-dev-gates@roxabi-marketplace
```

For local development, use `omp plugin link ./plugins/omp-dev-gates` from the checkout instead. Restart OMP, then invoke the skill with the brief or refer to decisions already in the session.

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
