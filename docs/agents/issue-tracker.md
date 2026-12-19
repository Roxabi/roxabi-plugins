# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues in `Roxabi/roxabi-plugins`.
Infer the repo from `git remote -v`; `gh` does this automatically inside a clone.

**Reads use `gh` directly.** Omp-build automated issue body, label, relation and
state writes go through UW, which uses the injected issue-triage writer and its
confirmation gates. Standalone issue-triage remains available for ordinary
triage; CI and humans may also change GitHub issues directly. An edit or native
close alone does not accept a Spec or establish calculated UW completion. Every
`/uw` verb and host-only route is listed in
[omp-build § UW operator command](../../plugins/omp-build/README.md#uw-operator-command).

## Read conventions

- **Read an issue**: `gh issue view <number> --comments`
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`, with `--label` / `--state` filters
- **Comment**: `gh issue comment <number> --body "..."` (heredoc for multi-line)
- **Close**: `gh issue close <number> --comment "..."`
- **Tree of open issues with parent/child hierarchy**: the `issue-triage` skill's `list`

`gh issue view` shows sub-issues and the dependency summary, so a read needs no
extra call to see relations.

## Relations and labels

Relations are **native GitHub**: sub-issues for parent/child, issue dependencies
for blocked-by / blocks. A `Blocked by: #12` line in a body is **not** a relation —
it is invisible to the frontier query and to `gh issue view`. Never write one.

For ordinary standalone triage, invoke the `issue-triage` skill (`/issue-triage`,
or `Skill("issue-triage:issue-triage")`); it accepts cross-repo refs
(`OWNER/REPO#N`). Omp-build uses UW for its automated issue writes.

| Need | Flag |
|---|---|
| Create an issue | `create --title "..." [--body "..."]` |
| Parent (issue is a child of N) | `--parent "#N"` |
| Children | `--add-child "#N,#M"` |
| Blocked by | `--blocked-by "#N"` |
| Blocks | `--blocks "#N"` |
| Tier | `--size S` \| `M` \| `L` \| `XL` |
| Priority | `--priority Urgent` \| `High` \| `Medium` \| `Low` (also `P0`–`P3` and the label spelling `P3-low`) |
| Type | `--type feat` \| `fix` \| `docs` \| `test` \| `chore` \| `ci` \| `perf` \| `epic` \| `research` \| `refactor` |
| Change an existing issue | `set <number> <same flags>` |

Requires the plugin: `omp plugin install issue-triage@roxabi-marketplace`. If the
skill is unavailable, **stop and say so** — do not fall back to `gh issue create`
for anything carrying a relation or a tier.

### Tier is mandatory

Every issue carries exactly one `size:` label. No label → M, stated aloud.

| Tier | κ | Delivery and review budget |
|---|---|---|
| S | 1–3 | No SC→Test matrix or decision brief; one independent reviewer, one round maximum. |
| M | 4–6 | SC→Test matrix in PR; native `/feature` writes a decision brief. One independent reviewer, two rounds maximum. |
| L | 7 | As M; one independent reviewer plus one targeted reviewer per affected risk axis; three rounds maximum. |
| XL | 8–10 | Never implemented. Split into ≤L children with `create --parent "#N"` before a branch or worktree; XL remains the parent. |

For manual OMP reviews only, `review-loop` governs the budget. Beyond the initial tier limit, only diagnosed technical fixes within that budget and the existing mandate may proceed with recorded authority. The budget grants no consent. Independent review of the exact head and all merge requirements still apply.

Review begins on the draft PR head, against acceptance criteria. One round is a full review and its corrections. The same reviewers then check only the delta and each blocker; a closing check is a new round only if a blocker remains or is introduced. A witness test is written only for a blocking finding possible in normal use. The counter belongs to the PR; at the bound, outside the continuation above, the operator chooses redesign, split, abandon, or an explicitly recorded risk exception. R-advisor, elon and R-architect run only on explicit operator request.

The tier is derived from the body by the κ rubric in the `issue-triage` skill
(files · risk · architecture · unknowns · domains), so **a body edit that
changes any κ input is not complete until the tier is re-asserted** —
`/issue-triage set <n> --size <tier>`.

It moves in both directions. Adding an acceptance criterion or pasting review
findings raises it; adding a reproduction or splitting work out of the issue
lowers it. Correcting a factual error touches no κ input and re-opens nothing.

Re-asserting the **same** tier writes no label event, so it leaves no trace that
anyone looked. When the answer is unchanged, say so in a comment instead — an
unchanged tier after a scope edit is a decision, and a decision nobody can
distinguish from an omission has not been recorded.

### Priority

The rubric lives in the `issue-triage` skill, § Priority Guidelines. `P1-high`
fires on either of two triggers: the milestone in progress, or a shipped check
that lies. A check that fails closed is `P2-medium`, and a parent caps its
feature slices but not its defects. This repo binds the two triggers:

- **Milestone**: the open parent issue of type `epic` that carries `P1-high`.
- **Shipped**: everything under `plugins/`, the published plugins. A gate,
  guard, verifier or success predicate there that reports a pass when it
  should fail or stop is `P1-high`, whatever the milestone.


### No `ready-for-agent`

This repo does not use that label. An issue is grabbable when every blocker is
closed — read `issue_dependencies_summary.blocked_by` (open blockers only), not a
label. Applying `ready-for-agent` would be a second, hand-maintained copy of a
fact GitHub already computes.

### Issues filed by CI

Workflows create issues with `gh issue create`, not through `issue-triage`,
because CI has no skill runtime. They arrive without a `size:` label. Set the
tier before `/feature`: `/issue-triage set <n> --size <tier>`.

- `.github/workflows/dependency-audit.yml` files two issues. The finding issue
  carries `security` + `dependencies` and is found again by `security` + its exact
  title. The "audit failed" issue carries `dependencies` only and is found by
  `dependencies` + its exact title; each failing run comments on it, and the next
  run on its ref that delivers its result (clean, or filed) closes it. Keep those
  labels and titles: a relabelled or renamed issue gets a duplicate on the next run.
- `.github/workflows/upstream-watch.yml` files or refreshes one `ci` issue per watched-entry
  drift. It identifies the issue by its stable `<!-- upstream-watch: <entry> -->` body marker;
  API, upstream, truncation, or filing failures fail the workflow so missed drift cannot report
  green.

## When a skill says "publish to the issue tracker"

Create a GitHub issue through `issue-triage`, with a `size:` label and whatever
relations the work implies.

**Exception — an issue already exists for the subject.** When the conversation is
already tracked by an issue (the grill ran before the spec, the issue holds the
decisions), **amend that issue** instead of publishing a second one. One subject,
one spec home. An amendment that changes a κ input re-opens the tier — see
[Tier is mandatory](#tier-is-mandatory).

## When a skill says "fetch the relevant issue"

`gh issue view <number> --comments`.

## Pull requests as a triage surface

**PRs as a request surface: no.**

PRs are the landing surface, not an intake queue: a PR merges once its head
carries the required `ci` and `review` checks; `review` comes from a head-bound
verdict comment (CONTRIBUTING.md § PR conventions). External PRs are not triaged
as feature requests.

## Labels in use

Type: `bug` `enhancement` `feature` `refactor` `docs` `documentation` `chore`
`ci` `research` `test`
Area: `dev-core` `marketplace` `forge` `backend` `frontend` `api` `infra`
`design` `init` `review` `dependencies` `javascript` `github_actions` `security`
(`security`: a human triage label, and the dedup key of dependency-audit's finding
issue · `dependencies` `javascript` `github_actions`: Dependabot PR labels;
`dependencies` is also the dedup key of dependency-audit's "audit failed" issue —
never remove either label from the workflow's issues)
Tier: `size:S` `size:M` `size:L` `size:XL` · `epic`
Priority: `P0-critical` `P1-high` `P2-medium` `P3-low` (legacy `priority:P2`,
`priority:P3`, `priority: low` exist; prefer the `PN-` form; meaning: [Priority](#priority))
Pipeline: `reviewed` (arms GitHub native auto-merge; the `PR_Main` checks still gate the merge) · `autorelease: pending` /
`autorelease: tagged` (written by release automation, never by hand)

Tracker vocabulary (what `issue-triage init` creates when missing; it never recolours an existing label):

| Label | Colour |
|---|---|
| `size:S` | bfd4f2 |
| `size:M` | fbca04 |
| `size:L` | d93f0b |
| `size:XL` | b60205 |
| `P0-critical` | b60205 |
| `P1-high` | d93f0b |
| `P2-medium` | fbca04 |
| `P3-low` | 0e8a16 |
| `epic` | ededed |
| `reviewed` | ededed |
