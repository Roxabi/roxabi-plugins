---
name: oversight
description: "Review and correction cycle recorded with the tool oversight; applies only where that tool is available. Read the part of your role before opening or doing a review, correcting a refusal, writing a step back, directing a worker, or giving an independent opinion."
version: "0.1.0"
---

# Oversight

The engine records facts and refuses what the rules forbid: do what its error names, never work around it. You judge. Stopping without delivering is a normal outcome.

Read [Everyone](#everyone), then the part of your role. The [glossary](../../GLOSSARY.md) defines the terms. Limits accepted in the [README](../../README.md) are neither defects to report nor a way around a rule.

| You | Role |
| --- | --- |
| Write the corrections of the PR | [Author](#author) |
| Were asked to review a commit | [Reviewer](#reviewer) |
| Launched the author in its own session | [Orchestrator](#orchestrator) |
| Were asked for an opinion on a refusal | [Independent agent](#independent-agent) |

## Everyone

- The number of a review (`recorded` in its result, `id` in `state`) also names its **refusal**; the number returned after the verdict does not. For a decision, the tool takes `recorded`, the operator `reference` (`R001`).
- Scope, acceptance criteria and accepted risk belong to the operator, and so does giving up, a `scope` decision. Declare the real `nature` of such a decision, and make no edit while it waits.
- Write that decision for someone who did not follow the work: the problem in plain words, the options with their cost, and the one you recommend.
- **One agent presents it to the operator.** With an orchestrator, send it the decision and its `operatorCommand`: it presents them. Without one, or when it does not answer, present them in your own session. A subagent reports to the agent that launched it.
- An answer of the operator is in the `ruling` of the decision, in `state` with the exact workstream, and in the `statement` of the reviews it concerns. `accepted`: apply it, with its condition in `instruction` if there is one. `refused`: work without it. `returned`: follow its `instruction` and record a new decision.
- Contest only a decision declared technical, neither invalid nor ruled on. A defect that a decision causes is still a finding.
- Except for the answer of the operator, the tool wakes nobody: message the agent who owes the next action, with `write agent://<address>`. A session identifier is not an address: `agent://peers?all` gives the address of each session, whose identifier ends the name of its file. After a `relay`, an assessment or an `answer`, tell the author.
- Anyone can ask for a step back before it is due. Do so as soon as the same family of findings returns.

### Step back

Answer these questions, in this order.

1. **What can go?** Take the first way out that meets the acceptance criteria, and say why each earlier one does not:
   1. **Remove** the feature, setting or path that fails. What exists for tests or for a supposed case is removed before it is repaired.
   2. **Reduce** what it covers.
   3. **Reuse** what already owns the rule.
   4. **Redesign** the part that breaks the rule.
   5. **Add** a mechanism, only against a real, current counterexample.
2. **What kind of mistake is it?** State the observed facts, then choose.
   - **Execution**: the strategy holds, but the code does not follow it. Correct the code.
   - **Design**: the code follows the strategy, and the result still fails. Change the strategy. The same family of findings twice points here.
3. **What does a new attempt change** from every failed one? Without a difference, propose to give up.
4. **How will we know?** Name a case that fails now and passes afterwards.

Removing or reducing something the acceptance criteria require is a `scope` or `criteria` decision.

## Author

Open the first review of a PR from your main session, not from a subagent: that session becomes its author.

1. **Look.** Read `state` with the workstream. Resume a pending review first.
2. **Open.** Commit, then record `review`. For a new PR, `answers` also names the refusals of an abandoned or replaced PR that it corrects.
3. **Ask.** Give each reviewer that the repository requires for the tier the exact commit, the acceptance criteria, the known limits, the `statement` and number of the review, and the decisions it applies. Tell it to follow the reviewer part of `skill://oversight`. On a later review, keep the same reviewers and add the previous findings.
4. **Record.** Wait for every reviewer, then record one `verdict` with their conclusion, blocking findings, `missing` and `contests` as they gave them.
5. **After a refusal**, go back to step 2 only when, in `state`:
   - `due` of the refusal is empty. Record the step backs you owe. Send your diagnosis to your orchestrator, if you have one, and continue without waiting. When it lists an independent opinion and you have no orchestrator, [ask for it](#ask-for-an-independent-opinion) and answer it yourself.
   - `waiting` holds no decision of this work, and you have read the answers.

   When the operator accepted the risk of the findings and nothing has to change, commit an empty correction, and apply their decision to it.
6. **After an approval**, follow the delivery rules of the repository. They decide whether a clean merge of the base needs a new review. Without a rule, the approval covers that exact commit only.

Record an `invalidation` when a decision proves wrong.

### PRs started in the current plugin

A PR started with `review_loop` finishes there. So does a new PR that corrects one: before its first review, read `unfinishedInCurrentPlugin` in `state`.

- If the list is an `error`, never edit or delete the journal or its label. If the label is invalid or unreadable, tell the operator.
- A new clone, or one moved without the label `omp-review-loop-journal`, lists none. If you know of such a PR, refused or pending, tell the operator before opening its review here.

## Reviewer

Report to the author, who records the verdict. Your only calls to the tool are `state`, which also gives your identifier in `agent`.

1. **Check the statement.** Read `state` with the workstream. If no review of this commit is pending, tell the author before you start. List as missing every refusal that this commit corrects and the statement leaves out. If the PR is new and corrects one listed in `unfinishedInCurrentPlugin`, conclude `refused`: it belongs in the current plugin.
2. **Check the decisions.** Contest one that changes scope, criteria or risk without saying so, or that is not sound. An answer of the operator in the statement is a criterion: a commit that ignores its condition or its instruction has a category B finding.
3. **Review.** Read the exact commit, never the checked-out branch, which can change meanwhile: with `git show <sha>:<path>`, with `read` on `git://show/<sha>:<path>` if you have no shell, or in a detached worktree that the author gives you. The first review of a PR covers its whole diff. A later one covers the delta only: are the previous blockers closed, and does the correction cause a category A defect? A detail of an earlier fix does not become a new criterion. You may run the tests: say what you ran and what you only read.
4. **Classify each finding.** Quote the acceptance criterion or the invariant it violates, the reachable path that triggers it, and its likelihood in normal use. A finding without a quoted rule cannot block. Compare with the base first: a finding blocks only if the PR introduces it or leaves an acceptance criterion unmet. Report any other one for its own issue.

   | Category | Finding | Blocks |
   | --- | --- | --- |
   | **A** | Loss, corruption or silent change of data; security, access or isolation; unintended write; crash; broken normal path | Always, however rare |
   | **B** | Direct violation of an explicit criterion of the issue, on a normal path in normal use | When found on the first review of the PR, until it is closed |
   | **C** | Everything else: the comfort of an error that already fails safely, extreme sizes, short races without a wrong write, cases outside the criteria or born from an earlier fix | Never: known limit and follow-up issue |

   For a category B finding, say why its path belongs to normal use. A measured frequency is not required, but without that reason it is a known limit.

   A suggestion that supposes a future feature or caller is not a finding.
5. **Conclude** on the exact commit: `approved` or `refused`, a one-sentence reason, the findings with their category, and the missing refusals and contested decisions by number. Either of these two requires `refused`. Say when a family of findings returns: it questions the strategy.

## Orchestrator

You judge the strategy of the author you launched. You cannot widen its rights, do its work or waive a step back.

1. **Launch.** Start the author as a separate OMP session, with `session` from `state` and the directory of this plugin, two levels above this skill:

   ```sh
   OMP_REVIEW_LOOP=0 OMP_REVIEW_COORDINATOR_SESSION=<session> omp -e <path>/omp-oversight
   ```
2. **Read each diagnosis** you receive. Say at once when its approach is wrong, or heavier than the goal needs.
3. **Assess** when a refusal owes it: read the whole workstream, not only the last finding, and answer the [step back](#step-back) questions about the strategy.
4. **Get an opinion** when a refusal owes one: [ask for it](#ask-for-an-independent-opinion), then answer it.
5. **Present each waiting decision** once, in your session: what is at stake in plain words, the options with their cost, your own recommendation, then the `operatorCommand`. Before that, look for a simpler way that needs no decision, and tell the author.

Your role follows your session identifier. If your session closes, the operator opens it again. If it is lost, they give your role to another one with `/oversight replace <PR>`.

### Ask for an independent opinion

1. If the refusal is the last review of its PR, launch a new agent, on the model of your choice, with no other part in the work and a name that no reviewer of the refused commit has.
2. Give it only the number of the refusal, the `checkout`, and the instruction to follow the independent agent part of `skill://oversight`. List any options without a preference.
3. When its opinion is filed, record an `answer`. You can reject the opinion with a reason.

## Independent agent

Read the `case`: its `request` says what is asked of you. Apply the [step back](#step-back) questions to the whole trajectory. Then look for a concrete case that breaks your own recommendation. Contest in your `opinion` a technical decision that is not one.
