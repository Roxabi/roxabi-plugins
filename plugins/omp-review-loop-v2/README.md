# omp-review-loop-v2

**Experimental and inactive.** This is the groundwork for the second version of the review loop, specified in [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177). It has no review behavior yet. Use [omp-review-loop](../omp-review-loop/README.md) for real work.

The plugin is in no marketplace catalog. It runs only when loaded by path, in a session where the current review loop is disabled:

```sh
OMP_REVIEW_LOOP=0 omp -e ./plugins/omp-review-loop-v2/index.ts
```

Without `OMP_REVIEW_LOOP=0`, it registers nothing and prints the reason once.

## State

Its private directory is `~/.local/state/omp-review-loop-v2`, or `OMP_REVIEW_LOOP_V2_DIR` when set, which must be an absolute path. Loading the plugin creates no file and leaves the files of the current plugin alone.

Each clone has one journal, `<identifier>.sqlite`, in that directory. The first review creates it, then writes its identifier in the label `omp-review-loop-v2` of the common Git directory. No command uses the journal yet.

- All worktrees of a clone share its journal. Moving the repository or a worktree changes nothing.
- A new clone starts without history. Copying a Git directory shares the journal.
- An invalid label, or a label whose journal is missing, blocks the reviews of that clone only. The error names the file. Restore it to keep the history. Deleting the label starts a new, empty journal.
- A power loss just after the first review of a clone can lose that review, or leave a label without a usable journal. The clone then stays blocked, with an error that names the file, until the label is deleted.
- An interrupted or failed first review can leave an unused file in either directory. No clone reads it.

## Vocabulary

See the [glossary](GLOSSARY.md).
