import { resolve } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { relayAnswer } from './command.ts'
import { admit, buildCase, describe } from './cycle.ts'
import { NATURES } from './events.ts'
import { currentBranch } from './hold.ts'
import { appendEvent, pinClone, readJournal } from './journal.ts'
import { readUnfinished, requireCommit, type UnfinishedPr } from './past.ts'
import { assignReference } from './registry.ts'

export function registerReviewLoop(pi: ExtensionAPI) {
  const z = pi.zod
  const id = z.number().int().positive()
  const text = z.string().regex(/\S/).max(600)
  const long = z.string().regex(/\S/).max(2000)
  const sha = z.string().regex(/^[0-9a-f]{40}$/)
  const name = z.string().regex(/\S/).max(120)
  const nature = z
    .enum(NATURES)
    .describe(
      'What the decision changes. technical: nothing the operator decided, so it applies at once. Otherwise the operator must answer first: scope, acceptance criteria, accepted risk, or dead-end to give up. State the change and its consequence',
    )

  const parameters = z
    .object({
      action: z.union([
        z
          .object({
            kind: z.literal('review'),
            pr: id,
            sha: sha.describe('Full identifier of the exact commit to review'),
            tier: z.enum(['S', 'M', 'L']),
            workstream: name.describe('Name shared by the related PRs'),
            goal: text
              .optional()
              .describe(
                'What the PR must achieve, for an outside reader. Required for the first review of a PR; later, only if it changed',
              ),
            answers: z
              .array(id)
              .optional()
              .describe(
                'Refusals this commit corrects, by review number. Required for the first review of a PR: [] states that there are none. Omit it later: the last refusal of the PR is linked automatically',
              ),
            applies: z
              .array(
                z
                  .object({
                    decision: id,
                    evidence: text.optional().describe('What is new, not reworded, if it is invalid'),
                  })
                  .strict(),
              )
              .describe('Decisions this commit applies, by the number of the decision or step back. [] when none'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('verdict'),
            review: id,
            sha,
            verdict: z.enum(['approved', 'refused']),
            reason: text,
            reviewers: z
              .array(name)
              .min(1)
              .describe(
                'Every agent that reviewed this commit, by its identifier, such as its task name. For a separate top-level session, its session identifier. None of them can file the independent opinion',
              ),
            findings: z
              .array(z.object({ category: z.enum(['A', 'B']), finding: text }).strict())
              .optional()
              .describe(
                'The blocking findings, with their category. Required for refused: [] states that there are none, and the reason says why it is refused',
              ),
            missing: z
              .array(id)
              .optional()
              .describe('To contest the statement of the review: refusals it also had to answer. Requires refused'),
            contests: z
              .array(id)
              .optional()
              .describe(
                'Decisions declared technical that the reviewer contests, for the same reason. The operator must then answer them. Requires refused',
              ),
          })
          .strict(),
        z
          .object({
            kind: z.literal('step-back'),
            review: id.describe('The refusal that requires it'),
            stepBack: z.enum(['diagnosis', 'assessment']),
            finding: text.describe('What the failure shows'),
            decision: text.describe('What to do now'),
            nature,
            check: text.describe('How to verify it'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('case'),
            review: id.describe('The refusal to give an independent opinion on'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('opinion'),
            review: id.describe('The refusal of the case'),
            finding: long.describe('Why the corrections keep failing'),
            recommendation: long.describe('The strategy to follow, simplest first'),
            objections: long.describe('What must be answered before the correction resumes, with counterexamples'),
            contests: z
              .array(id)
              .optional()
              .describe(
                'Decisions declared technical that these objections contest. The operator must then answer them',
              ),
          })
          .strict(),
        z
          .object({
            kind: z.literal('answer'),
            opinion: id,
            answer: long.describe('For each objection, whether it is accepted, and why'),
            decision: text.describe('What to do now'),
            nature,
            check: text.describe('How to verify it'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('decision'),
            workstream: name,
            decision: text,
            nature,
            review: id
              .optional()
              .describe('The refusal it is about. No correction of it is reviewed while the operator must answer'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('invalidation'),
            decision: id.describe('Number of the decision or step back'),
            reason: text,
          })
          .strict(),
        z
          .object({
            kind: z.literal('contest'),
            decision: id.describe(
              'Decision declared technical, about a PR that this session directs as its orchestrator. For a reviewer, use contests of the verdict; for an independent agent, contests of its opinion',
            ),
            reason: text.describe('Why it is not technical, or not sound'),
          })
          .strict(),
        z
          .object({
            kind: z.literal('takeover'),
            pr: id.describe('PR to continue from this session. The previous session can no longer write on it'),
          })
          .strict(),
        z
          .object({
            kind: z
              .enum(['stop', 'resume', 'release'])
              .describe(
                'Orchestrator only. stop: until resume, no review of the PR opens, nor a new PR that answers its refusals. A replacement already open continues: stop it too. release: ends its own role',
              ),
            pr: id,
            reason: text,
          })
          .strict(),
        z
          .object({
            kind: z.literal('relay'),
            reference: z
              .string()
              .regex(/^R\d+$/)
              .describe('The waiting decision, such as R001'),
            answer: z
              .union([
                z.object({ ruling: z.enum(['accepted', 'refused']) }).strict(),
                z.object({ ruling: z.literal('returned'), instruction: text }).strict(),
              ])
              .describe(
                'What the operator wrote to you, never your own opinion. returned: the decision cannot be applied as it is, and the instruction says what to propose instead, also when they accept under a condition',
              ),
          })
          .strict(),
        z.object({ kind: z.literal('state'), workstream: name.optional().describe('Adds its whole history') }).strict(),
      ]),
      checkout: z
        .string()
        .regex(/\S/)
        .optional()
        .describe('Directory of the work, when it is not the current one, such as the worktree of a launched worker'),
    })
    .strict()

  pi.registerTool({
    name: 'review_loop_v2',
    label: 'Review loop V2',
    description:
      'Record the reviews of a PR, their verdicts, step backs and decisions, one action per call. Open a review before asking for it and give the reviewer its statement, which the reviewer can contest. One session writes on a PR; another declares a takeover first. The orchestrator that launched the author gives its strategic assessments and can stop the PR. An independent opinion comes from a new agent with no other role: it reads the case, which the plugin builds, then files its opinion itself, its only write action. The orchestrator, or the author when there is none, records the answer. The result names this session and lists pending reviews and unanswered refusals, with the step backs due. Open the review from the worktree of the reviewed branch, or name it in checkout. Decisions listed in waiting need the operator: give them the operatorCommand, and never answer in their place. When they answer you in words instead, relay it: they confirm it in a dialog. The answer appears in the state of the workstream. After an error, read the state before retrying: the action may be recorded. It approves no PR and no merge. No code or secrets.',
    loadMode: 'essential',
    approval(input) {
      const parsed = parameters.safeParse(input)
      return parsed.success && ['state', 'case'].includes(parsed.data.action.kind) ? 'read' : 'write'
    },
    parameters,
    async execute(_id, params, signal, _update, ctx) {
      const { action, checkout = '.' } = parameters.parse(params)
      const cwd = resolve(ctx.cwd, checkout)
      const session = ctx.sessionManager.getSessionId()
      const agent = ctx.agent.id
      let details: object
      if (action.kind === 'state') {
        let unfinishedInCurrentPlugin: UnfinishedPr[] | { error: string }
        try {
          unfinishedInCurrentPlugin = readUnfinished(cwd)
        } catch (error) {
          // The rest of the state stays useful.
          unfinishedInCurrentPlugin = { error: (error as Error).message }
        }
        const known = describe(readJournal(cwd) ?? [], action.workstream)
        details = { session, agent, ...known, unfinishedInCurrentPlugin }
      } else if (action.kind === 'case') {
        details = buildCase(readJournal(cwd) ?? [], action.review)
      } else if (action.kind === 'relay') {
        await relayAnswer(ctx, action.reference, action.answer, signal)
        details = { session, reference: action.reference, ...action.answer }
      } else {
        // Set by the launcher of a worker. The identifier outlives the process of the orchestrator.
        const orchestrator = process.env.OMP_REVIEW_COORDINATOR_SESSION || undefined
        const checkClone = pinClone(cwd)
        if (action.kind === 'review') requireCommit(cwd, action.sha)
        const request = action.kind === 'review' ? { ...action, branch: currentBranch(cwd) } : action
        const unfinished = action.kind === 'review' ? readUnfinished(cwd) : []
        const entries = appendEvent(cwd, (known, journal) => {
          checkClone()
          const event = admit(known, request, { session, agent, orchestrator }, unfinished)
          if (event.kind !== 'decision' && event.kind !== 'step-back' && event.kind !== 'answer') return event
          return { ...event, reference: assignReference(journal, cwd) }
        })
        const recorded = entries.at(-1)
        const known = describe(entries)
        details = { session, recorded: recorded?.id, reference: recorded?.event.reference, ...known }
        if (ctx.hasUI) {
          // Any action can make a decision wait: a verdict or an opinion that contests one does too.
          const before = new Set(describe(entries.slice(0, -1)).waiting.map(({ reference }) => reference))
          for (const { reference, operatorCommand } of known.waiting) {
            if (!before.has(reference)) ctx.ui.notify(`${reference} waits for your answer: ${operatorCommand}`, 'info')
          }
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })
}
