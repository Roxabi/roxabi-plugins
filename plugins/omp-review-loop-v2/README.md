# omp-review-loop-v2

**Experimental.** This is the second version of the review loop, in progress and specified in [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177). It records the review cycle, refuses a review while a step back is missing and makes the branch read-only until then. Use [omp-review-loop](../omp-review-loop/README.md) for real work.

The plugin is in no marketplace catalog. It runs only when loaded by path, in a session where the current review loop is disabled:

```sh
OMP_REVIEW_LOOP=0 omp -e ./plugins/omp-review-loop-v2/index.ts
```

Without `OMP_REVIEW_LOOP=0`, it registers nothing and prints the reason once.

## Cycle

The tool `review_loop_v2` takes one action per call.

| Action | Records |
| --- | --- |
| `review` | The PR, exact commit, tier, workstream, refusals answered and decisions applied |
| `verdict` | `approved` or `refused`, on the exact commit of a pending review |
| `step-back` | A diagnosis or a strategic assessment on a refusal: the finding, the decision and how to verify it |
| `decision` | A decision taken outside a step back |
| `invalidation` | Why a decision, or the decision of a step back, is no longer valid |
| `state` | Nothing. Lists pending reviews and unanswered refusals; with a workstream, its whole history and decisions |

- **Refusals answered.** The first review of a PR names the refusals it corrects, or states that there are none with `[]`. Later reviews are linked to the last refusal of the PR automatically, and to nothing after an approval. The reviewer sees this statement and contests it with a refused verdict that lists the `missing` refusals. They then count as if the review had named them.
- **Step backs.** A review is refused while a refusal it answers lacks a step back. The error names the refusal, the step back and who owes it. The PR, branch, worktree or session changes nothing.
- **Refused commits.** A refused commit cannot be reviewed again: a correction is a new commit.
- **Invalid decisions.** A review that applies one is refused unless it gives new evidence.
- **Errors.** Read the state before retrying: a failure can follow a recorded action.

## Read-only branch

A review records the branch checked out where it is opened, so open it from the worktree of the reviewed branch. While a refusal recorded on a branch has no correction and lacks a step back, that branch is read-only in every session, subagents included. The error names the missing step back.

- **Available.** Reading, search, questions, agents, `review_loop_v2` and messages to `agent://`.
- **Blocked.** Every other tool, because it can write: edits, the shell, `eval`, language servers and MCP tools. So is a task with `isolated: true`, because OMP applies its changes to the branch.
- **Scope.** The branch checked out in the session's directory decides, not the path. The read-only state follows a worktree that moves. Other branches are free, and so is an edit made from one of them to a file of the read-only branch.
- **Work already running.** Only calls made after the refusal are blocked. An isolated task or a command launched before it can still change the branch. The change stays visible in Git, and unreviewed until the step back is recorded. [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177) accepts this limit.
- **Current plugin.** Its refusals name no branch, so they make none read-only here. A review here that answers one and is refused does.
- **Limits.** A detached HEAD, including during a rebase, or a renamed branch is not read-only. Neither is a branch whose label or journal cannot be used. A new review is refused all the same.

An independent opinion cannot be recorded yet ([#1185](https://github.com/Roxabi/roxabi-plugins/issues/1185)). Once one is due, after three failed corrections, the next review stays refused.

## State

Its private directory is `~/.local/state/omp-review-loop-v2`. Loading the plugin creates no file and leaves the files of the current plugin alone.

Each clone has one journal, `<identifier>.sqlite`, in that directory. The first recorded action creates it, then writes its identifier in the label `omp-review-loop-v2` of the common Git directory.

- All worktrees of a clone share its journal. Moving the repository or a worktree changes nothing.
- A new clone starts without history. Copying a Git directory shares the journal.
- An invalid label, or a label whose journal is missing, blocks the reviews of that clone only. The error names the file. Restore it to keep the history. Deleting the label starts a new, empty journal.
- A power loss just after the first review of a clone can lose that review, or leave a label without a usable journal. The clone then stays blocked, with an error that names the file, until the label is deleted.
- An interrupted or failed first review can leave an unused file in either directory. No clone reads it.

## History of the current plugin

The reviews, verdicts, decisions and operator answers recorded by [omp-review-loop](../omp-review-loop/README.md) stay in force. They are read from its journals at each use, never copied. Those files are never modified. Budgets, extensions and session mandates are ignored.

- The source is the journal recorded for the path of the clone, limited to the reviews whose commit exists in the clone, or that a review here already names. The first recorded action, or `attach`, records its path in the journal of the clone, so a later move keeps it. `state` finds it but writes nothing: if the clone moves before any recorded action, run `attach` with its former path.
- With no journal at that path, nothing is attached, even when another journal holds reviews of the same commits. This is the normal case of a product cloned from a template.
- `/review-loop-v2 attach <source>` attaches a journal. The source is the journal file, or the former path of the clone. A journal without any commit of the clone is refused.
- `/review-loop-v2 detach` gives the clone a new journal without history. Use it on a copied Git directory. The former journal and the other clone do not change.
- Its reviews have names such as `v1-3fa92c1b-42`, never plain numbers: the first part comes from the path of the journal, the second is the review in it. Use them in `answers`, `missing` and `step-back`. The state lists them with the others.
- A PR can pass from one plugin to the other and back. The clock plays no part. A refusal of the current plugin stays due until that plugin approves the PR, or a review of the same PR here names it, which is automatic. Until then it counts as following the last refusal of the PR here, and the next review answers both.
- An approval in one plugin closes nothing in the other: the next review still answers the refusal.
- An old refusal attached late is due too, and can count one failed correction too many.
- They count in the progress like any other refusal, but that plugin records no step back. A long chain can owe several. The error names each one, and the refusal to record it on.
- A PR with a pending review in the current plugin cannot start one here. Record its verdict or stop it there first.
- A refusal whose last decision changes the scope, the criteria or the accepted risk waits for the operator's answer in the current plugin. Until then, no correction can answer it, even from another PR. A technical decision does not wait. A decision withdrawn or sent back by the orchestrator still waits until a new one is recorded there.
- If the current plugin was interrupted while writing, its journal cannot be read without modifying it. The error names the file, and only the clones that use it are blocked. The current plugin repairs it at its next use in that clone.
- If a journal of the current plugin is restored to an earlier state, a refusal that no review here named is lost without a warning. If a review here named it, the clone is blocked with an error: restore the journal, or run `/review-loop-v2 detach`.

One case cannot be told apart: a product cloned from a template, then placed at the former path of that template, finds the reviews of the template. Run `/review-loop-v2 detach` there.

## Vocabulary

See the [glossary](GLOSSARY.md).
