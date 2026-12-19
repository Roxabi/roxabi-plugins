# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues in `{{REPO}}`.
Infer the repo from `git remote -v`; `gh` does this automatically inside a clone.

**Reads use `gh` directly.** Use standalone issue-triage for ordinary triage.
Omp-build automated issue body, label, relation and state writes go through UW.
Humans may also change GitHub issues directly; an edit or native close alone does
not accept a Spec or establish calculated UW completion.

## Relations

Relations are **native GitHub**: sub-issues for parent/child, issue dependencies
for blocked-by / blocks. A `Blocked by:` line in a body is **not** a relation.

| Need | Flag |
|---|---|
| Create an issue | `create --title "..."` |
| Parent | `--parent "#N"` |
| Blocked by | `--blocked-by "#N"` |
| Tier | `--size S` \| `M` \| `L` \| `XL` |
| Priority | `--priority P0` \| `P1` \| `P2` \| `P3` |
| Change an existing issue | `set <number> <same flags>` |

### Tier is mandatory

Every issue carries a `size:` label. No label → M, stated aloud.

| Label | κ | Review and delivery |
|---|---|---|
| `size:S` | 1–3 | One independent reviewer; one round maximum. |
| `size:M` | 4–6 | SC→Test matrix and decision brief; one independent reviewer, two rounds maximum. |
| `size:L` | 7 | As M, plus one targeted reviewer per affected risk axis; three rounds maximum. |
| `size:XL` | 8–10 | Never implemented; split into ≤L children with `create --parent "#N"`. |

For manual OMP reviews only, `review-loop` governs the budget. Beyond the initial tier limit, only diagnosed technical fixes within that budget and the existing mandate may proceed with recorded authority. The budget grants no consent. Independent review of the exact head and all merge requirements still apply.

### No `ready-for-agent`

This repo does not use that label. An issue is grabbable when every blocker is
closed. Applying `ready-for-agent` would be a second copy of a fact GitHub
already computes.

## Labels in use

{{LABELS}}
