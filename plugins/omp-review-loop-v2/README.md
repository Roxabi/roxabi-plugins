# omp-review-loop-v2

**Experimental and inactive.** This is the scaffold of the second version of the review loop, specified in [#1177](https://github.com/Roxabi/roxabi-plugins/issues/1177). It has no review behavior yet. Use [omp-review-loop](../omp-review-loop/README.md) for real work.

The plugin is in no marketplace catalog. It runs only when loaded by path, in a session where the current review loop is disabled:

```sh
OMP_REVIEW_LOOP=0 omp -e ./plugins/omp-review-loop-v2/index.ts
```

Without `OMP_REVIEW_LOOP=0`, it registers nothing and prints the reason once.

## State

Its private directory is `~/.local/state/omp-review-loop-v2`, or `OMP_REVIEW_LOOP_V2_DIR` when set. Loading the plugin creates no file and leaves the files of the current plugin alone.

## Vocabulary

See the [glossary](GLOSSARY.md).
