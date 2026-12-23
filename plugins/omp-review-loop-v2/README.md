# omp-review-loop-v2

**Experimental.** This is the second version of the review loop, in progress and specified in [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177). It records the review cycle, and refuses a review while a step back or an answer of the operator is missing. Use [omp-review-loop](../omp-review-loop/README.md) for real work.

The plugin is in no marketplace catalog. It runs only when loaded by path, in a session where the current review loop is disabled:

```sh
OMP_REVIEW_LOOP=0 omp -e ./plugins/omp-review-loop-v2
```

Without `OMP_REVIEW_LOOP=0`, it registers nothing and prints the reason once.

Name the directory, not `index.ts`: OMP then also loads the [procedure](skills/review-loop-v2/SKILL.md), a skill that tells the author, the reviewer, the orchestrator and the independent agent what to do. With `index.ts` alone, add `--skill ./plugins/omp-review-loop-v2/skills/review-loop-v2`. This page describes what the plugin does; the procedure describes how to work with it.

## Cycle

The tool `review_loop_v2` takes one action per call.

| Action | Records |
| --- | --- |
| `review` | The PR, its goal, exact commit, tier, workstream, refusals answered and decisions applied |
| `verdict` | `approved` or `refused`, on the exact commit of a pending review, with the agents that reviewed it and the findings that block |
| `step-back` | A diagnosis or a strategic assessment on a refusal: the finding, the decision and how to verify it |
| `case` | Nothing. Gives an independent agent the case of a refusal |
| `opinion` | From an independent agent: its opinion on the strategy, after a refusal |
| `answer` | The answer to an opinion: which objections are accepted, the decision and how to verify it |
| `decision` | A decision taken outside a step back, about one refusal if named |
| `invalidation` | Why a decision, or the decision of a step back, is no longer valid |
| `contest` | Why a decision declared technical is not, or is not sound |
| `takeover` | That this session continues a PR in place of the one that followed it |
| `stop`, `resume` | From the orchestrator: no review of the PR opens until it resumes |
| `release` | From the orchestrator: the end of its role on the PR |
| `relay` | The answer that the operator wrote to the agent about a waiting decision, once they confirm it |
| `state` | Nothing. Lists pending reviews, unanswered refusals and decisions that wait for the operator; with a workstream, its whole history and decisions |

- **Refusals answered.** The first review of a PR names the refusals it corrects, or states that there are none with `[]`. Later reviews are linked to the last refusal of the PR automatically, and to nothing after an approval. The reviewer sees this statement and contests it with a refused verdict that lists the `missing` refusals. They then count as if the review had named them.
- **Step backs.** A review is refused while a refusal it answers lacks a step back. The error names the refusal, the step back and who owes it. The PR, branch, worktree or session changes nothing.
- **Reviewed commits.** The clone must hold the commit. The remote is not asked: fetch it first, or name in `checkout` a directory of the right clone. Another worktree of the same clone holds it too, so the plugin cannot tell that the review is opened from the wrong one.
- **Refused commits.** A refused commit cannot be reviewed again: a correction is a new commit.
- **Blocking findings.** A refusal lists them in `findings` with their category, A or B, or states with `[]` that there are none. The case and the history show them. The plugin refuses nothing because of a category.
- **Invalid decisions.** A review that applies one is refused unless it gives new evidence.
- **Errors.** Read the state before retrying: a failure can follow a recorded action.

## Independent opinion

It is due after three failed corrections, and can be filed earlier on any refusal that is the last review of its PR. The plugin launches no agent.

1. A new agent reads the `case`. The plugin builds it from the journal: the goals, reviews, refusals, failed corrections, step backs, opinions and decisions of every workstream of the PR, and of the PRs it descends from. It asks about strategy and simplification, not for another code review. The author adds nothing to it.
2. The agent files its `opinion` itself. Several opinions can be filed, and each stays visible. None replaces another.
3. The orchestrator, or the author when there is none, records an `answer` to each opinion. The step back is then complete and the count of failed corrections restarts at zero. Until then, the review of any correction that descends from the refusal is refused, even when the opinion was not required.

An opinion is advice: the answer can reject it. Its decision can be applied or invalidated like that of any step back.

The agent that files an opinion has no other part in the recorded work. A session that recorded anything else, or directs or directed a PR, is refused. So are the reviewers of the refused commit, which the verdict names. After its opinion, a session can record only opinions, and cannot direct a new PR. This relies on what the verdict states, and on agent identifiers: a new agent with the name of a reviewer is refused, so give it another one.

## Decisions of the operator

Every decision, in a step back, in the answer to an opinion or on its own, declares what it changes: `technical`, `scope`, `criteria`, `risk` or `dead-end`. It gets a number such as `R001`, unique on the machine and never reused. An interruption can lose a number.

- **Technical.** It applies at once and never waits.
- **The four others.** They wait for the operator. Meanwhile, no commit that applies the decision is reviewed or approved, nor any that answers its refusal, directly or through later refusals, on any PR.
- **Contest.** The reviewer contests a technical decision by listing it in `contests` with a refused verdict. An independent agent lists it in `contests` with its opinion, for its objections: this gives it no other write action. The orchestrator of a PR that the decision concerns uses `contest`, and no other session can. Without a refusal named, the decision concerns every PR of its workstream. The decision then waits like the others.
- **Withdrawal.** Only the session that took a waiting decision, or the one that replaced it on the PR of its refusal, withdraws it with `invalidation`. The work continues without it. Proposing it again takes a new decision.

When a decision starts to wait, the session that recorded or contested it shows one notification with its number and the command that answers it. It is never repeated. A session without an interface, such as a subagent, shows nothing: the decision stays in the list of `/review-loop-v2`.

The operator answers and steps in with a command. They can also answer in words, such as "accept R001", to the orchestrator or to any other main session: the agent calls `relay`, and a dialog shows the decision with the answer as the agent understood it. Nothing is recorded until the operator confirms, and Enter alone cancels. Subagents and sessions without an interface are refused.

| Command | Effect |
| --- | --- |
| `/review-loop-v2` | Lists the decisions that wait for you in all the clones of the machine: number, directory of the repository, PR and recommendation. Choose one to open it |
| `/review-loop-v2 R001` | Shows the decision, from any directory. Accept it, refuse it or send it back with an instruction |
| `/review-loop-v2 12` | Shows the history of PR 12, oldest first, with that of the PRs whose refusals it answers |
| `/review-loop-v2 hold 12` | No review of PR 12 opens, nor of a new PR that answers its refusals, and the branch of its last review is read-only |
| `/review-loop-v2 stop 12` | Same effect, but tells the agents that the work ends |
| `/review-loop-v2 instruct 12` | Adds an instruction to the PR. New PRs that answer its refusals receive it too |
| `/review-loop-v2 resume 12` | Lifts the hold or stop, and the stop of the orchestrator |
| `/review-loop-v2 remove 12` | Ends the role of the orchestrator |
| `/review-loop-v2 replace 12` | Gives the role to this session, or to the one named |

- **Viewing.** The list and the history record nothing and create no file. They open every file read-only.
- **Unreadable journal.** The list shows its path on a warning line and says that it is incomplete. The other clones stay listed. A number whose first action was interrupted before its journal existed gives no warning. An interrupted write also makes a journal unreadable here, until an agent reads the `state` in that clone. The history gives the same message. If the registry of numbers is unreadable, the list says so: open any decision by its number, then the list again.
- **Linked PRs.** The history covers the direct parents only. It names their own parents: open those by number.
- **Shown proposal.** An answer applies to the text shown. If the decision was withdrawn, contested or answered meanwhile, nothing is recorded.
- **Effect of an answer.** An accepted decision can be applied. A refused or returned one cannot, even with new evidence, and the work continues without it. An accepted dead end ends the work on its refusal. The operator can open a decision again and change the answer. No answer approves a PR or a merge.
- **Another repository.** The commands with a PR number act on the repository of the current directory. Add a directory after the PR number to name another one. If another repository takes the directory while the PR is shown, nothing is recorded.
- **New orchestrator.** A session that filed an independent opinion cannot be one.
- **Limits.** A PR is known from its first recorded review. Agents are not woken: they read answers and instructions in the results of `review_loop_v2`. A pending review can still receive its verdict during a hold or a stop.

## PRs started in the current plugin

A PR started in [omp-review-loop](../omp-review-loop/README.md) finishes there. This plugin only recognizes it: a number, a commit and a reason, `pending review` or `refused`. It copies no event of the current plugin, and never writes to its files.

- **Refused here.** No review opens for a PR that has a pending review in the current plugin, or whose last verdict there is a refusal, even if it was then stopped. Continue in the current plugin, in a session where it is enabled.
- **Accepted here.** A PR whose last verdict there is an approval starts here with a new chain.
- **New PRs.** The error of a first review without `answers` lists the unfinished PRs, and so does `unfinishedInCurrentPlugin` in the state. If the new PR corrects one of them, continue in the current plugin instead.
- **Source.** The journal of the current plugin named by its label, the file `omp-review-loop-journal` in the common Git directory. Without a label, the path of the clone names it. Only the reviews whose commit exists in the clone count. It is read each time and never remembered, and this plugin never writes the label.
- **Moved clone.** With a label, it still sees these PRs. Without one, it no longer does, and they can start here as new ones: finish them before moving the clone, or put it back at its former path.
- **New clone.** It has no label and does not see them.
- **Invalid or unreadable label.** No review opens in this clone. The error names the file, and so does the state. The operator repairs it.
- **Unreadable journal.** After an interrupted write in the current plugin, no review opens in this clone. The state shows the error. Read the status with the current plugin to repair its journal.
- **Limits.** A review whose commit Git has deleted is forgotten. A review that opens in the current plugin at the very moment one is recorded here is not seen. If the path passes to another repository during an action and comes back before the check, the action can use the facts or the journal of that other repository. A replacement that lasts is refused. An unlabelled repository placed at the former path of its own template sees the PRs of the template there: a PR with the same number is refused here. The current plugin may refuse it too. A manual review then remains. A new PR that hides that it corrects one of these PRs loses their history, unless the reviewer contests it.

## Read-only branch

Only the operator makes a branch read-only, by holding or stopping a PR. A review records the branch checked out where it is opened, so open it from the worktree of the reviewed branch. Until the operator resumes the PR, the branch of its last review is read-only in every session, subagents included. The error gives the reason of the operator.

- **Available.** Reading, search, questions, agents, `review_loop_v2` and messages to `agent://`.
- **Blocked.** Every other tool, because it can write: edits, the shell, `eval`, language servers and MCP tools. So is a task with `isolated: true`, because OMP applies its changes to the branch.
- **Scope.** The branch checked out in the session's directory decides, not the path. The read-only state follows a worktree that moves. Other branches are free, and so is an edit made from one of them to a file of the read-only branch.
- **Work already running.** Only calls made after the hold are blocked. An isolated task or a command launched before it can still change the branch. The change stays visible in Git, and unreviewed until the PR resumes.
- **Limits.** A detached HEAD, including during a rebase, or a renamed branch is not read-only. Neither is a branch whose label or journal cannot be used. A new review is refused all the same.

## What is not locked

The current plugin enforces these protections. This one leaves them to the procedure, by decision of the operator in [#1221](https://github.com/Roxabi/roxabi-plugins/issues/1221): the locks mostly stopped harmless work.

- **While a step back is due.** Commands, edits and isolated tasks stay available, so the author can check a hypothesis before writing the diagnosis. The author can also start a correction too early: the change stays visible in Git, and no review of it opens before the step back. The operator decided it in [#1229](https://github.com/Roxabi/roxabi-plugins/issues/1229).
- **During a review.** The shell, file changes and messages stay available, to the author and to the reviewers. The branch can change while a reviewer reads it, and a reviewer with a shell can push or write on GitHub. Only its instructions forbid it.
- **MCP servers.** Reviewers keep those of the session that launches them.
- **Tier.** Each review declares it again. An author can lower it and ask for fewer reviewers, but the journal keeps the tier of each review.
- **While the operator decides.** Files can change, so an agent may write code that the answer makes useless. Its review is refused until then.
- **Before a review is open.** A reviewer can be launched. If the author never opens the review, a refusal is not recorded and no step back becomes due.

## Roles

Roles follow the PR, not the workstream: two workers can advance side by side. The first review of a PR records its author, the session that opens it, and its orchestrator, the session that launched the author. The launcher passes its session identifier in `OMP_REVIEW_COORDINATOR_SESSION`. Nothing asks for a confirmation.

- **Author.** Only this session records reviews, verdicts and diagnoses on the PR. It also gives the strategic assessment and answers the opinions when there is no orchestrator.
- **Takeover.** Any session of the clone can read. To write on a PR another session follows, it declares a takeover. The previous session can then record nothing on that PR. The orchestrator, its stop and the step backs due stay the same. Answering a refusal from a new PR takes nothing over.
- **Orchestrator.** It alone gives the strategic assessment and answers the independent opinions, and can stop the PR. A stop also refuses a new PR that answers a refusal of the stopped one. A replacement PR already open continues: the orchestrator directs it too, and stops it by name. A pending review can still receive its verdict. The orchestrator cannot do the work of the author or waive a step back.
- **End of the role.** Session identifiers decide, never a process or a delay: a restored session keeps its role, and silence changes nothing. The orchestrator can end its role on a PR once any stop is lifted. The operator can remove or replace it at any time, and lift its stop.
- **New PR.** It keeps the orchestrator of the refusals it answers. It is refused when its author was launched by another one.
- **Contested statement.** When a contest reveals a refusal that has an orchestrator, a PR without one receives it. A PR that already has one keeps it.
- **Decisions.** Only the author or the orchestrator of a PR invalidates the decisions about its refusals, step backs included. A decision that names no refusal belongs to the workstream.
- **Other directory.** `checkout`, next to `action`, names the worktree concerned when it is not the current directory.

A worker restored without `OMP_REVIEW_COORDINATOR_SESSION` keeps the orchestrator of its known PRs and of those that answer their refusals. An unrelated new PR then has none.

## State

Its private directory is `~/.local/state/omp-review-loop-v2`. Loading the plugin creates no file and leaves the files of the current plugin alone.

Each clone has one journal, `<identifier>.sqlite`, in that directory. The first recorded action creates it, then writes its identifier in the label `omp-review-loop-v2` of the common Git directory.

One registry, `decisions.sqlite`, gives the numbers of decisions for the whole machine. It is separate from the registry of the current plugin, and holds the journal and directory of each decision, not its text. Deleting it restarts the numbers.

- All worktrees of a clone share its journal. Moving the repository or a worktree changes nothing.
- A new clone starts without history. Copying a Git directory shares the journal, until the operator runs `/review-loop-v2 detach` from the copy. The original keeps the journal, unchanged.
- An invalid label, or a label whose journal is missing, blocks the reviews of that clone only. The error names the file. Restore it to keep the history. Deleting the label starts a new, empty journal.
- A power loss just after the first review of a clone can lose that review, or leave a label without a usable journal. The clone then stays blocked, with an error that names the file, until the label is deleted.
- An interrupted or failed first review can leave an unused file in either directory, also when another repository takes the path for good during that review. No clone reads it.

## Vocabulary

See the [glossary](GLOSSARY.md).
