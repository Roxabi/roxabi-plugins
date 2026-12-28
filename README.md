# Roxabi Plugins

Open-source plugins maintained by Roxabi for Claude Code and Oh My Pi (OMP).

## Install

```bash
# Claude Code: issue-triage
claude plugin marketplace add Roxabi/roxabi-plugins
claude plugin install issue-triage

# OMP: choose independent plugins
omp plugin marketplace add Roxabi/roxabi-plugins
omp plugin install issue-triage@roxabi-marketplace
omp plugin install omp-build@roxabi-marketplace
omp plugin install omp-review-loop@roxabi-marketplace
omp plugin install omp-dev-gates@roxabi-marketplace
omp plugin install omp-identity@roxabi-marketplace

# Tern: optional companion plugins
tern plugin install github.com/Roxabi/roxabi-plugins/tern-plugins/omp-identity
```

Restart OMP after installing or upgrading a plugin; do not use `/reload-plugins`.

GitHub drafts require semantic confidentiality review; existing-tool scanning is best-effort, not a new automatic publisher gate. See the [issue-triage instructions](plugins/issue-triage/skills/issue-triage/SKILL.md#public-safe-publication) and [omp-build instructions](plugins/omp-build/skills/feature/SKILL.md#public-safe-publication). No scanner dependency or native adapter is added.

## Retained plugins

| Plugin | Host | Description |
|--------|------|-------------|
| [issue-triage](plugins/issue-triage/README.md) | Claude Code, OMP | GitHub triage CLI, tracker template shared with `omp-build` init, complete-observation writer, guarded native close/reopen effects and κ tier calculator; labels and native relations, no Projects V2. |
| [omp-dev-gates](plugins/omp-dev-gates/README.md) | OMP | `/skill:design-loop` drafts criteria, maps outcomes and resumes partial epics. Read-only proposals keep decision-dependent criteria out of full coverage while preserving independent checks and separating plans from reported results. |
| [omp-identity](plugins/omp-identity/README.md) (`0.5.3`) | OMP | Shows repository, branch, issue/PR and session role. Refreshes orchestrator WIP in the background. Shares human and autonomous decision summaries with Tern. Routes requests to open a dossier, never an answer. |
| [omp-review-loop](plugins/omp-review-loop/README.md) (`0.21.0`) | OMP | Open a decision (`/review-loop open D001`) for the action, problem and cost, then **Détails** for the evidence. Request a different plan without accepting a change of mandate. Delegate technical corrections (`/review-loop delegate session`) or browse `pending`, `autonomous` and `history`. No GitHub writes. |
| [omp-review-loop-v2](plugins/omp-review-loop-v2/README.md) | OMP | Experimental next review loop. Records reviews, verdicts, step backs and decisions, and refuses a review while a step back or an answer of the operator is missing. In no catalog. Load it by path; without `OMP_REVIEW_LOOP=0` it only prints why it stays inactive. |
| [omp-build](plugins/omp-build/README.md) | OMP | `/feature` frames leaf work, prepares its mandate and worktree, and resumes from the observed state of its bound PR. Opt-in framing loads form instructions by interview stage. A fully specified Leaf needs no clarification; only the operator confirms framing publication. The session implements, reviews and corrects. The delivery CLI verifies the merge and closes only with proof. `/uw` manages Specs and reads historical records. Parent delivery is suspended until [#1031, slice 6](https://github.com/Roxabi/roxabi-plugins/issues/1031). [Local validation slots with a 7 GiB reserve, priority tickets and repositories, light pushes, timeouts and timing logs](plugins/omp-build/README.md#local-validation-slots-linux) · [Distribution contract](plugins/omp-build/README.md#owned-distribution). |

`issue-triage` is in both host catalogs. `omp-build`, `omp-dev-gates`, `omp-identity` and `omp-review-loop` appear only in the [OMP catalog](.omp-plugin/marketplace.json). `omp-review-loop-v2` is in neither.

### Tern plugins

Native [Tern](https://docs.stencil.so/tern/) Luau plugins live under `tern-plugins/` (separate from OMP/Claude `plugins/`):

| Plugin | Description |
|--------|-------------|
| [omp-identity](tern-plugins/omp-identity/README.md) (`0.10.0`) | Hover for a summary or click **OMP Orchestrators** for the current host’s live sessions and decisions. Install on both machines for remote Tern sessions. Also provides tab titles, live counters, gathering, quiet turn-end alerts and a **Dépôts** board of sessions, issues and pull requests by repository. |

OMP workstations can opt in to adaptive local validation slots for `/feature` pushes and manual commands. Admission depends on available memory and on a peak estimated from past runs of the same command. Commands keep the caller's CPUs. Run `omp-heavy status` to see the estimates and why commands are waiting. The local timing journal records waits and resource use, rotates at 5 MB and keeps one archive.

Covered delivery discovery searches relevant mandate branches across all PR states; canonical bindings remain the association authority. New-policy bindings require the mandate's branch and base to match the PR. The first uncovered legacy succession retains two exhaustive observations; incomplete historical coverage refuses rather than silently scanning or assuming absence. See the [discovery contract](plugins/omp-build/README.md#storage-and-recovery).

`/feature pause <reference>` stops only the matching Feature in the current session. Run `/feature <reference>` to continue from Git and GitHub. `/feature abandon <reference>` publishes revocation of the exact mandate; neither command changes PR merge settings.

Assisted framing is opt-in: set `OMP_BUILD_FRAMING=1` before starting OMP (any other value or none means off). Off, a `/feature` source that needs framing stops with a restart instruction before any interview or tool hold, and `omp_build_framing_submit` is not registered. See the [plugin README](plugins/omp-build/README.md).

Initial `/feature` framing preserves the selected source and requires genuine aggregate confirmation. `ctrl+alt+u` opens a readable proposal with explicit confirm, refuse and defer actions; it does not approve. Escape or `Plus tard` keeps that exact proposal pending for the same shortcut in the same live session and location, including confirmations other than framing. Commands receive an immediate UI receipt before long reads; phase status and shortcut feedback distinguish preparation, pending decisions and started actions without adding model progress messages. If a move is needed, the operator performs `/move`, attests its observed success at the destination, and continues the same UW without retyping. Framing is not a Mandate; host and provider behavior requires separate qualification. See the [omp-build guide](plugins/omp-build/README.md).

Framing shows the next operator action above the editor. The confirmation leads with the publication effects and the final Spec; `Détails` keeps the audit trail available without repeating it in the summary.

New `/feature` framing requires a tooling pin that matches the installed package and procedure bytes. A prior-release pin can refuse framing after an upgrade; existing-mandate delivery does not use the pin. For an isolated installation, `/tooling-pin status` reports the current pin and `/tooling-pin activate` offers root-operator confirmation of the target repository's `OMP_BUILD_TOOLING_SHA`. Approval is session- and clone-scoped, never a shared-pin update or workflow authorization; see the [activation procedure](plugins/omp-build/README.md#isolated-session-tooling-pin).

This repository's `reviewed` label arms GitHub native auto-merge; the `PR_Main`
ruleset requires `ci` and App-issued `review` on the head. Kit merge-on-green is
separate: the operator can issue a scoped grant for the reviewed head, with or
without native omp-build history. See [landing safeguards](plugins/omp-build/README.md#existing-review-and-landing-safeguards).

## Active external curation

The active external catalog is the `status: active` projection of
[`.claude-plugin/external-registry.json`](.claude-plugin/external-registry.json), mirrored by
[`.claude-plugin/curated-marketplaces.json`](.claude-plugin/curated-marketplaces.json). The
registry retains deprecated entries as historical records; they are not install recommendations.
Upstream Watch is separate: it monitors only explicit omp-build `watched_paths`, not this catalog.

| Marketplace | Source |
|-------------|--------|
| agent-browser | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) |
| claude-plugins-official | [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) |
| knowledge-work-plugins | [anthropics/knowledge-work-plugins](https://github.com/anthropics/knowledge-work-plugins) |
| anthropic-agent-skills | [anthropics/skills](https://github.com/anthropics/skills) |
| visual-explainer | [nicobailon/visual-explainer](https://github.com/nicobailon/visual-explainer) |
| ui-ux-pro-max-skill | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) |
| unkillable-forge | [go-silex/unkillable-forge](https://github.com/go-silex/unkillable-forge) |
| roxabi-video-engine | [Roxabi/roxabi-production](https://github.com/Roxabi/roxabi-production) |
| impeccable | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) |
| frontend-slides | [zarazhangrui/frontend-slides](https://github.com/zarazhangrui/frontend-slides) |
| mattpocock-skills | [mattpocock/skills](https://github.com/mattpocock/skills) |

See [External marketplace curation](CONTRIBUTING.md#external-marketplace-curation) for the curation and retirement lifecycle.

### Roxabi Forge publisher

Install the curated `unkillable-forge` plugin from [`https://github.com/go-silex/unkillable-forge`](https://github.com/go-silex/unkillable-forge) (marketplace `unkillable-forge`, plugin `unkillable-forge@unkillable-forge`). Follow its `unkillable-forge-setup` skill with an operator-provided Roxabi instance profile: read origin `https://forge.roxabi.dev`, with management origin and Access issuer supplied by the operator. Run interactive `connect`, then `config-proposal`, and publish with `unkillable-forge-publish`.

## Documentation

- [Contributing](CONTRIBUTING.md) — workflow, plugin creation, release and curation
- [Issue tracker contract](docs/agents/issue-tracker.md) — relations, tiers and labels read by `issue-triage`
- [Website portfolio audit](playbooks/website-portfolio-audit.md) — read-only procedure: inventory, SEO, GEO, security/quality, performance, network synthesis
- [Historical archive](archived/README.md) — inert source, former guides, ADRs, analyses and archived playbooks; not runtime dependencies and not the live audit procedure

## License

AGPL-3.0
