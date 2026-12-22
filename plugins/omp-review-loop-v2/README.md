# omp-review-loop-v2

**Experimental and inactive.** This is the groundwork for the second version of the review loop, specified in [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177). It has no review behavior yet. Use [omp-review-loop](../omp-review-loop/README.md) for real work.

The plugin is in no marketplace catalog. It runs only when loaded by path, in a session where the current review loop is disabled:

```sh
OMP_REVIEW_LOOP=0 omp -e ./plugins/omp-review-loop-v2/index.ts
```

Without `OMP_REVIEW_LOOP=0`, it registers nothing and prints the reason once.

## State

Its private directory is `~/.local/state/omp-review-loop-v2`. Loading the plugin creates no file and leaves the files of the current plugin alone.

Each clone has one journal, `<identifier>.sqlite`, in that directory. The first review creates it, then writes its identifier in the label `omp-review-loop-v2` of the common Git directory.

- All worktrees of a clone share its journal. Moving the repository or a worktree changes nothing.
- A new clone starts without history. Copying a Git directory shares the journal.
- An invalid label, or a label whose journal is missing, blocks the reviews of that clone only. The error names the file. Restore it to keep the history. Deleting the label starts a new, empty journal.
- A power loss just after the first review of a clone can lose that review, or leave a label without a usable journal. The clone then stays blocked, with an error that names the file, until the label is deleted.
- An interrupted or failed first review can leave an unused file in either directory. No clone reads it.

## History of the current plugin

The reviews, verdicts, decisions and operator answers recorded by [omp-review-loop](../omp-review-loop/README.md) stay in force. They are read from its journals at each use, never copied. Those files are never modified. Budgets, extensions and session mandates are ignored.

- The source is the journal recorded for the path of the clone, limited to the reviews whose commit exists in the clone. Once found, it is recorded in the journal of the clone, so a later move keeps it.
- With no journal at that path, nothing is attached, even when another journal holds reviews of the same commits. This is the normal case of a product cloned from a template.
- `/review-loop-v2 attach <source>` attaches a journal. The source is the journal file, or the former path of the clone. A journal without any commit of the clone is refused.
- `/review-loop-v2 detach` gives the clone a new journal without history. Use it on a copied Git directory. The former journal and the other clone do not change.
- A refusal whose last decision changes the scope, the criteria or the accepted risk waits for the operator's answer in the current plugin. Until then, no correction can answer it, even from another PR. A technical decision does not wait. A decision withdrawn or sent back by the orchestrator still waits until a new one is recorded there.
- If the current plugin was interrupted while writing, its journal cannot be read without modifying it. The error names the file, and only the clones that use it are blocked. The current plugin repairs it at its next use in that clone.

One case cannot be told apart: a product cloned from a template, then placed at the former path of that template, finds the reviews of the template. Run `/review-loop-v2 detach` there.

## Vocabulary

See the [glossary](GLOSSARY.md).
