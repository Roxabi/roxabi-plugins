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
| `review` | The PR, its goal, exact commit, tier, workstream, refusals answered and decisions applied |
| `verdict` | `approved` or `refused`, on the exact commit of a pending review, with the agents that reviewed it |
| `step-back` | A diagnosis or a strategic assessment on a refusal: the finding, the decision and how to verify it |
| `case` | Nothing. Gives an independent agent the case of a refusal |
| `opinion` | From an independent agent: its opinion on the strategy, after a refusal |
| `answer` | The answer to an opinion: which objections are accepted, the decision and how to verify it |
| `decision` | A decision taken outside a step back |
| `invalidation` | Why a decision, or the decision of a step back, is no longer valid |
| `takeover` | That this session continues a PR in place of the one that followed it |
| `stop`, `resume` | From the orchestrator: no review of the PR opens until it resumes |
| `release` | From the orchestrator: the end of its role on the PR |
| `state` | Nothing. Lists pending reviews and unanswered refusals; with a workstream, its whole history and decisions |

- **Refusals answered.** The first review of a PR names the refusals it corrects, or states that there are none with `[]`. Later reviews are linked to the last refusal of the PR automatically, and to nothing after an approval. The reviewer sees this statement and contests it with a refused verdict that lists the `missing` refusals. They then count as if the review had named them.
- **Step backs.** A review is refused while a refusal it answers lacks a step back. The error names the refusal, the step back and who owes it. The PR, branch, worktree or session changes nothing.
- **Refused commits.** A refused commit cannot be reviewed again: a correction is a new commit.
- **Invalid decisions.** A review that applies one is refused unless it gives new evidence.
- **Errors.** Read the state before retrying: a failure can follow a recorded action.

## Independent opinion

It is due after three failed corrections, and can be filed earlier on any refusal that is the last review of its PR. The plugin launches no agent.

1. A new agent reads the `case`. The plugin builds it from the journal: the goals, reviews, refusals, failed corrections, step backs, opinions and decisions of every workstream of the PR, and of the PRs it descends from. It asks about strategy and simplification, not for another code review. The author adds nothing to it.
2. The agent files its `opinion` itself. Several opinions can be filed, and each stays visible. None replaces another.
3. The orchestrator, or the author when there is none, records an `answer` to each opinion. The step back is then complete and the count of failed corrections restarts at zero. Until then, the review of any correction that descends from the refusal is refused and its branch is read-only, even when the opinion was not required.

An opinion is advice: the answer can reject it. Its decision can be applied or invalidated like that of any step back.

The agent that files an opinion has no other part in the recorded work. A session that recorded anything else, or directs or directed a PR, is refused. So are the reviewers of the refused commit, which the verdict names. After its opinion, a session can record only opinions, and cannot direct a new PR. This relies on what the verdict states, and on agent identifiers: a new agent with the name of a reviewer is refused, so give it another one.

## Read-only branch

A review records the branch checked out where it is opened, so open it from the worktree of the reviewed branch. While a refusal recorded on a branch has no correction and lacks a step back, that branch is read-only in every session, subagents included. The error names the missing step back.

- **Available.** Reading, search, questions, agents, `review_loop_v2` and messages to `agent://`.
- **Blocked.** Every other tool, because it can write: edits, the shell, `eval`, language servers and MCP tools. So is a task with `isolated: true`, because OMP applies its changes to the branch.
- **Scope.** The branch checked out in the session's directory decides, not the path. The read-only state follows a worktree that moves. Other branches are free, and so is an edit made from one of them to a file of the read-only branch.
- **Work already running.** Only calls made after the refusal are blocked. An isolated task or a command launched before it can still change the branch. The change stays visible in Git, and unreviewed until the step back is recorded. [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177) accepts this limit.
- **Limits.** A detached HEAD, including during a rebase, or a renamed branch is not read-only. Neither is a branch whose label or journal cannot be used. A new review is refused all the same.

## Roles

Roles follow the PR, not the workstream: two workers can advance side by side. The first review of a PR records its author, the session that opens it, and its orchestrator, the session that launched the author. The launcher passes its session identifier in `OMP_REVIEW_COORDINATOR_SESSION`. Nothing asks for a confirmation.

- **Author.** Only this session records reviews, verdicts and diagnoses on the PR. It also gives the strategic assessment and answers the opinions when there is no orchestrator.
- **Takeover.** Any session of the clone can read. To write on a PR another session follows, it declares a takeover. The previous session can then record nothing on that PR. The orchestrator, its stop and the step backs due stay the same. Answering a refusal from a new PR takes nothing over.
- **Orchestrator.** It alone gives the strategic assessment and answers the independent opinions, and can stop the PR. A stop also refuses a new PR that answers a refusal of the stopped one. A replacement PR already open continues: the orchestrator directs it too, and stops it by name. A pending review can still receive its verdict. The orchestrator cannot do the work of the author or waive a step back.
- **End of the role.** Session identifiers decide, never a process or a delay: a restored session keeps its role, and silence changes nothing. The orchestrator can end its role on a PR once any stop is lifted. The operator's way to remove or replace it comes with [#1186](https://github.com/Roxabi/roxabi-plugins/issues/1186).
- **New PR.** It keeps the orchestrator of the refusals it answers. It is refused when its author was launched by another one.
- **Contested statement.** When a contest reveals a refusal that has an orchestrator, a PR without one receives it. A PR that already has one keeps it.
- **Decisions.** Only the author or the orchestrator of a PR invalidates the decision of its step backs. A decision taken outside a step back belongs to the workstream.
- **Other directory.** `checkout`, next to `action`, names the worktree concerned when it is not the current directory.

A worker restored without `OMP_REVIEW_COORDINATOR_SESSION` keeps the orchestrator of its known PRs and of those that answer their refusals. An unrelated new PR then has none.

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
