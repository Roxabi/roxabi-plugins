# omp-dev-gates

Use [design-loop](skills/design-loop/SKILL.md) to turn one settled request into a proposal you can assess in the current OMP session. It needs no `omp-build` installation, workflow record or third-party skills.

## Install

```sh
omp plugin marketplace add Roxabi/roxabi-plugins
omp plugin install omp-dev-gates@roxabi-marketplace
```

For local development, use `omp plugin link ./plugins/omp-dev-gates` from the checkout instead. Restart OMP, then invoke the skill with the brief or refer to decisions already in the session.

## Example

```text
/skill:design-loop On staging, the invoice CSV must reproduce each invoice's reference amount to the cent. Exclude credit notes. Finance imports the CSV for reconciliation.
```

The draft identifies the target, sources, responsibilities, exclusions and assumptions. Each acceptance criterion names the state and inputs to check, the method and the expected observation. For example, an exported 14.34 against a reference of 14.35 would fail even if another row offset the cent. Checking the total alone would miss that defect.

These are proposed checks, not test results. The skill stops at the draft. It instructs the agent to work read-only; it does not install a write guard, change the project or tracker, or grant permission to deliver.
