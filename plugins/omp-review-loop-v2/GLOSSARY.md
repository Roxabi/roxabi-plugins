# Review loop V2

## Language

**Refusal**: A review whose verdict asks for changes. It is named by the number of its review.

**Correction**: A new commit that answers one or more refusals. The review that examines it records which ones.

**Failed correction**: A correction whose next review also refuses, even for a different defect.

**Failure count**: The number of failed corrections since the last independent opinion, `n` in the rules. Each review has its own, derived from the refusals it answers. An approval restarts it at zero.

**Decision**: What to do next, recorded on its own or in a step back. It becomes a correction only when a reviewed commit applies it. Once recorded as invalid, it can be applied again only with new evidence.

**Reserved decision**: A decision about the scope, the acceptance criteria, the accepted risk or a dead end. It waits for the operator, whose answer no agent can give: an agent can only relay it, and the operator confirms. A technical decision does not wait, unless it is contested.

**Contest**: The statement, by the reviewer, the orchestrator or an independent agent, that a decision declared technical is not, or is not sound. It holds the decision until its author withdraws it or the operator answers.

**Decision number**: The name of a decision for the operator, such as `R001`. It is unique on the machine and never reused.

**Hold**: The order of the operator to pause a PR. Its branch is read-only and no review opens until the operator resumes it. A stop of the operator has the same effect, but means that the work ends.

**Step back**: A required pause before the next review of a correction. After one failed correction, the author writes a diagnosis. After two, the orchestrator writes a strategic assessment, or the author when there is no orchestrator. After three, an independent opinion is required. Anyone involved can ask for any of the three earlier. Only the review waits: the branch stays writable.

**Read-only branch**: The branch of the last review of a PR that the operator holds or stopped. Tools that can write are blocked there. The refusal of the next review is the guarantee; this state only prevents accidental edits.

**Journal**: The append-only record of the review events of one clone. Everything else is derived from it.

**Label**: The file in the common Git directory of a clone that names its journal. Worktrees share it; another clone has its own.

**Workstream**: The shared memory of related PRs: their history and open obligations. It is not a counter, and it never carries approvals or rights from one PR to another.

**Author**: The one active session that writes the corrections of a PR. Another session of the same clone can take over by declaring it.

**Takeover**: The declaration by which a session becomes the author of a PR. The previous author can no longer write on it. Nothing else changes.

**Orchestrator**: The session that launched the author of a PR. It can restrict the author, never widen its rights. Only that orchestrator or the operator ends the role. A PR that answers a refusal keeps its orchestrator.

**Stop**: The order of an orchestrator to open no further review of a PR, nor a new PR that answers its refusals. A replacement already open needs its own. Only the orchestrator of that PR or the operator lifts it.

**Independent opinion**: The step back required after three failed corrections, filed by an agent with no other role in the work, on the strategy rather than the code. It is complete, and the count of failed corrections restarts at zero, once the orchestrator, or the author when there is none, has answered it. It approves neither a PR nor a merge.
