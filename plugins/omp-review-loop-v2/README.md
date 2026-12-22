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

## Vocabulary

See the [glossary](GLOSSARY.md).
