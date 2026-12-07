import { isAbsolute } from 'node:path'
import {
  canonicalValueDigest,
  effectiveMandateRole,
  effectiveTier,
  type MandateRecord,
  resolveSpecEffective,
  type SpecEffective,
  selectWorkflowBinding,
} from '../dist/contracts.js'
import { resolveFeatureAuthority } from '../roxabi/feature-continuation-admission.ts'
import { revokeFeatureMandate } from '../roxabi/feature-continuation-controls.ts'
import {
  assembleObservationBase,
  type FeatureAdmissionObservation,
} from '../roxabi/feature-continuation-observation.ts'
import { type SelectedFeature, selectFeatureMandate } from '../roxabi/feature-continuation-selection.ts'
import type { ContinueFeatureInput, ContinueFeatureResult } from '../roxabi/feature-contract.ts'
import { requireMandateCheckout } from '../roxabi/feature-selection.ts'
import { acceptOwnMaterialDecision } from '../roxabi/workflow-material-decision.ts'

type BoundPull = { number: number; head: string; state: 'OPEN' | 'MERGED' }

export type FeatureReady = {
  kind: 'ready'
  repository: string
  issue: number
  mandate: string
  branch: string
  base: string
  worktree: string
  acceptedSpec: SpecEffective
  acceptedBodySha256: string
  liveIssueBodyDiffers: boolean
  pr?: BoundPull
}

export type FeatureFinish = Pick<FeatureReady, 'repository' | 'issue' | 'mandate'> & {
  kind: 'finish-ready'
  cwd: string
  pr: Pick<BoundPull, 'number' | 'head'>
}

export type Admission = ContinueFeatureResult | FeatureReady | FeatureFinish

function blocked(reason: string): ContinueFeatureResult {
  return { kind: 'blocked', reason }
}

function deliveryStop(observation: FeatureAdmissionObservation): ContinueFeatureResult | null {
  const { deliveryAdmission } = observation
  if (deliveryAdmission === null) return blocked('uw-delivery-admission-required')
  const diagnostics =
    'diagnostics' in deliveryAdmission
      ? deliveryAdmission.diagnostics
      : deliveryAdmission.admission.deliverable.diagnostics
  if (diagnostics.length > 0) return { kind: 'blocked', reason: 'uw-delivery-admission-refused', diagnostics }
  return null
}

function observedBoundPull(
  mandate: MandateRecord,
  { delivery, evidence }: FeatureAdmissionObservation,
): BoundPull | ContinueFeatureResult | undefined {
  if (delivery === null) return undefined
  const { number, head, state, branch, base, scope, binding: observedBinding } = delivery
  if (state === 'CLOSED') {
    return {
      kind: 'blocked',
      reason: 'pr-discovery-closed',
      diagnostics: [
        { code: 'pr-discovery-closed', message: `PR #${number} closed without merging. Inspect it before resuming.` },
      ],
    }
  }
  if (scope.repository !== mandate.repository || branch !== mandate.payload.branch || base !== mandate.payload.base)
    return blocked('binding-mismatch')
  const binding = selectWorkflowBinding({
    pullRequest: scope,
    histories: evidence.causal.histories,
    native: { branch, base },
  })
  if (binding.status === 'absent') return observedBinding === null ? undefined : blocked('binding-mismatch')
  if (binding.status !== 'bound') {
    return { kind: 'blocked', reason: binding.status, diagnostics: binding.diagnostics }
  }
  if (
    observedBinding === null ||
    binding.binding.recordId !== observedBinding.recordId ||
    binding.mandateRecord.recordId !== mandate.recordId ||
    binding.mandateRecord.repository !== mandate.repository ||
    binding.mandateRecord.target !== mandate.target
  )
    return blocked('binding-mismatch')
  return { number, head, state }
}

export async function admitFeature(input: ContinueFeatureInput, classified?: () => void): Promise<Admission> {
  if (input.control === 'abandon') {
    classified?.()
    return revokeFeatureMandate(input)
  }
  const authority = await resolveFeatureAuthority(input)
  if ('kind' in authority) return authority
  if (input.owned?.() === false) return blocked('continuation-owner-revoked')
  const { control } = input
  if (control === 'material-decision') {
    classified?.()
    return acceptOwnMaterialDecision(input, authority, async () => ({
      kind: 'terminal',
      reason: 'material-decision-accepted',
    }))
  }
  const reader = input.read ?? input.uw
  const { identity } = authority
  const principal =
    control === 'select' && authority.selection.status === 'applicable' && identity.ok && identity.onPrincipal
      ? identity.sessionTop
      : null
  const beforeCheckout =
    principal !== null && isAbsolute(principal)
      ? (selected: SelectedFeature) => admitPrincipalFinish(selected, principal)
      : undefined
  const selected = await selectFeatureMandate(
    control,
    undefined,
    authority,
    input.uw,
    reader,
    input.owned,
    beforeCheckout,
  )
  if ('kind' in selected) return selected
  classified?.()
  return admitSelectedFeature(input, selected)
}

/** `finish` rechecks the live mandate and completion proof but does not need the feature branch. */
async function admitPrincipalFinish(
  selected: SelectedFeature,
  cwd: string,
): Promise<FeatureFinish | ContinueFeatureResult | null> {
  const { authority, mandate, acceptedSpec } = selected
  const { selection, scope } = authority
  if (selection.status !== 'applicable' || mandate === null || acceptedSpec === null) return null
  if (
    selection.mandate.recordId !== mandate.recordId ||
    mandate.repository !== scope.repository ||
    mandate.target !== scope.target ||
    effectiveMandateRole(mandate.payload.role, acceptedSpec) !== 'feature'
  ) {
    return null
  }
  const observation = await assembleObservationBase(selected)
  if ('kind' in observation) return observation
  const pr = observedBoundPull(mandate, observation)
  if (pr === undefined) return null
  if ('kind' in pr) return pr
  if (pr.state !== 'MERGED') return null
  const effective = readySpec(observation, acceptedSpec)
  if ('kind' in effective) return effective
  return {
    kind: 'finish-ready',
    repository: scope.repository,
    issue: selected.number,
    mandate: mandate.recordId,
    cwd,
    pr,
  }
}

async function admitSelectedFeature(input: ContinueFeatureInput, selected: SelectedFeature): Promise<Admission> {
  const issueAuthority = selected.authority
  const { selection, context, identity, scope } = issueAuthority
  if (selection.status === 'refused') {
    return { kind: 'blocked', reason: selection.reason, diagnostics: selection.evidence }
  }
  const { mandate, acceptedSpec } = selected
  if (mandate === null || acceptedSpec === null) return blocked('mandate-spec-missing')
  if (issueAuthority.onPrincipal || input.principal || !identity.ok || !isAbsolute(identity.sessionTop))
    return blocked('session-not-intended-worktree')
  const checkout = await requireMandateCheckout({ cwd: input.cwd, git: context.git, scope, mandate })
  if (checkout !== null) return checkout
  const observation = await assembleObservationBase(selected)
  if ('kind' in observation) return observation
  const effective = readySpec(observation, acceptedSpec)
  if ('kind' in effective) return effective
  const { base, branch } = mandate.payload
  if (base === null || branch === null) return blocked('mandate-checkout-unreadable')
  const pr = observedBoundPull(mandate, observation)
  if (pr !== undefined && 'kind' in pr) return pr
  return {
    kind: 'ready',
    repository: scope.repository,
    issue: selected.number,
    mandate: mandate.recordId,
    branch,
    base,
    worktree: identity.sessionTop,
    acceptedSpec: effective,
    acceptedBodySha256: acceptedSpec.snapshot.raw.bodySha256,
    liveIssueBodyDiffers: selected.issue.body !== acceptedSpec.snapshot.raw.body,
    ...(pr === undefined ? {} : { pr }),
  }
}

function readySpec(
  observation: FeatureAdmissionObservation,
  acceptedSpec: NonNullable<SelectedFeature['acceptedSpec']>,
): ContinueFeatureResult | SpecEffective {
  const problem = deliveryStop(observation)
  if (problem !== null) return problem
  const current = observation.facts.currentSpec
  if (
    current === null ||
    current.snapshot.spec.version !== acceptedSpec.snapshot.spec.version ||
    effectiveTier(current.tier) !== effectiveTier(acceptedSpec.tier) ||
    current.children.length !== 0 ||
    canonicalValueDigest(current.inheritedOwnSpecRefs) !== canonicalValueDigest(acceptedSpec.inheritedOwnSpecRefs) ||
    canonicalValueDigest(current.coverage) !== canonicalValueDigest(acceptedSpec.coverage)
  )
    return { kind: 'operator-decision', reason: 'material-spec' }
  const causal = observation.evidence.causal
  const effective = resolveSpecEffective({
    mode: 'current',
    own: acceptedSpec.ref,
    histories: causal.histories,
    graph: causal.observation.graph,
  })
  return effective.ok ? effective.value : { kind: 'operator-decision', reason: 'material-spec' }
}
