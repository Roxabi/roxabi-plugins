# Review loop V2

## Language

**Correction**: A new commit that answers one or more refusals.

**Failed correction**: A correction whose next review also refuses, even for a different defect.

**Step back**: A required pause before the next review of a correction. After one failed correction, the author writes a diagnosis. After two, the orchestrator writes a strategic assessment, or the author when there is no orchestrator. After three, an independent opinion is required. Anyone involved can ask for any of the three earlier.

**Journal**: The append-only record of the review events of one clone. Everything else is derived from it.

**Label**: The file in the common Git directory of a clone that names its journal. Worktrees share it; another clone has its own.

**Attached journal**: A journal of the current plugin whose reviews belong to the history of a clone. It is only read.

**Workstream**: The shared memory of related PRs: their history and open obligations. It is not a counter, and it never carries approvals or rights from one PR to another.

**Author**: The one active session that writes the corrections. Another session of the same clone can take over by declaring it.

**Orchestrator**: The session that launched the author. It can restrict the author, never widen its rights. Only that orchestrator or the operator ends the role.

**Independent opinion**: The step back required after three failed corrections, given by someone other than the author and the orchestrator. The count of failed corrections then restarts at zero. It approves neither a PR nor a merge.
