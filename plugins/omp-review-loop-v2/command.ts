import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent'
import {
  admitIntervention,
  admitRuling,
  describe,
  type Intervention,
  presentDecision,
  presentHistory,
  presentPr,
} from './cycle.ts'
import type { RulingEvent } from './events.ts'
import { detachJournal, type Entry, extendJournal, findJournal, journalPath, openJournal } from './journal.ts'
import { attachPast, recordEvent } from './past.ts'
import { listReferences } from './registry.ts'

const USAGE =
  'Use /review-loop-v2 alone to list the decisions that wait for you, or R001 to answer one. A PR number shows its history; hold, instruct, stop, resume, remove or replace before it steps in. Add the directory of the repository when it is not this one. In the clone concerned, attach <journal or former path of the clone> replaces the journals of the current plugin that it remembers, and detach separates a copied Git directory'

const ANSWERS = [
  { label: 'Accept', description: 'The agents can apply it. This approves neither a PR nor a merge' },
  { label: 'Refuse', description: 'It cannot be applied. The work continues without it' },
  { label: 'Send back', description: 'It cannot be applied. You write an instruction for the agents' },
]

/** The only way to answer a decision or to step in: agents cannot run a command. */
export function registerOperator(pi: ExtensionAPI) {
  pi.registerCommand('review-loop-v2', {
    description:
      'Operator: lists waiting decisions; R001 answers one; <PR> shows its history; hold, instruct, stop, resume, remove or replace <PR> steps in; attach <journal or former path> and detach manage the history of this clone',
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main' || !ctx.hasUI) throw new Error('Only the operator can use this command')
      const command = args.trim()
      if (!command) {
        await listWaiting(ctx)
        return
      }
      if (/^R\d+$/i.test(command)) {
        const reference = command.toUpperCase()
        const found = listReferences('open').find(({ number }) => number === Number(reference.slice(1)))
        if (!found) throw new Error(`${reference} is not a decision of this machine`)
        await answerDecision(ctx, reference, found)
        return
      }
      const source = /^attach\s+(.+)$/.exec(command)?.[1]
      if (source) {
        const journal = attachPast(ctx.cwd, source, ctx.sessionManager.getSessionId())
        ctx.ui.notify(`Attached: ${journal}. The state of the review loop lists its unfinished PRs`, 'info')
        return
      }
      if (command === 'detach') {
        await detach(ctx)
        return
      }
      const [, act, pr, directory = '.'] =
        /^(?:(hold|instruct|stop|resume|remove|replace)\s+)?#?([1-9]\d*)(?:\s+(.+))?$/.exec(command) ?? []
      if (!pr) throw new Error(USAGE)
      const cwd = resolve(ctx.cwd, directory)
      if (act) await stepIn(ctx, act, Number(pr), cwd)
      else showHistory(ctx, Number(pr), cwd)
    },
  })
}

/** Where a decision was recorded. */
type Source = { journal: string; directory: string }

/** What the operator reads when a view cannot use a journal. A view repairs nothing. */
const describeUnreadable = ({ journal, directory }: Source, error: unknown) => ({
  label: `Unreadable journal: ${journalPath(journal)}`,
  description: `Repository: ${directory}. ${(error as Error).message}. If a write was interrupted, have an agent read the state with review_loop_v2 in this clone, then open this view again`,
})

/** The decisions that wait in every journal that holds a numbered one. An unreadable journal has its own line. */
async function listWaiting(ctx: ExtensionCommandContext) {
  const unreadable: { label: string; description: string }[] = []
  const waiting: { label: string; description: string; reference: string; source: Source }[] = []
  for (const [journal, sources] of Map.groupBy(viewReferences(), (source) => source.journal)) {
    const last = sources[sources.length - 1]
    try {
      for (const { reference = '', nature, workstream, prs, decision } of describe(openJournal(journal, 'view'))
        .waiting) {
        const { directory } = sources.find(({ number }) => number === Number(reference.slice(1))) ?? last
        const subject = prs.length > 0 ? `PR ${prs.join(', ')}` : `no PR yet, ${workstream}`
        waiting.push({
          label: `${reference} · ${directory} · ${subject}`,
          description: `${nature}: ${decision}`,
          reference,
          source: { journal, directory },
        })
      }
    } catch (error) {
      if (isUnpublished(last)) continue
      unreadable.push(describeUnreadable(last, error))
    }
  }
  if (waiting.length + unreadable.length === 0) {
    ctx.ui.notify('No decision waits for you', 'info')
    return
  }
  const missing = unreadable.length > 0 ? `\nIncomplete list. Unreadable journals: ${unreadable.length}` : ''
  const choice = await ctx.ui.select(
    `Decisions that wait for you: ${waiting.length}${missing}`,
    [...unreadable, ...waiting].map(({ label, description }) => ({ label, description })),
  )
  const chosen = waiting.find(({ label }) => label === choice)
  if (chosen) await answerDecision(ctx, chosen.reference, chosen.source)
  const warning = unreadable.find(({ label }) => label === choice)
  if (warning) ctx.ui.notify(`${warning.label}\n${warning.description}`, 'warning')
}

function viewReferences() {
  try {
    return listReferences('view')
  } catch (error) {
    throw new Error(
      `The waiting decisions cannot be listed. ${(error as Error).message}. If a write was interrupted, open any decision by its number, such as /review-loop-v2 R001, then the list again`,
      { cause: error },
    )
  }
}

/**
 * Whether a first action was interrupted, or lost a race, after its number was given: it left no journal, and its
 * clone does not name one. A journal that the clone still names is lost instead.
 */
function isUnpublished({ journal, directory }: Source): boolean {
  if (existsSync(journalPath(journal))) return false
  try {
    return findJournal(directory) !== journal
  } catch {
    // Without the clone, nothing tells it from a loss.
    return false
  }
}

function showHistory(ctx: ExtensionCommandContext, pr: number, cwd: string) {
  const journal = requireJournal(cwd)
  let entries: Entry[]
  try {
    entries = openJournal(journal, 'view')
  } catch (error) {
    const { label, description } = describeUnreadable({ journal, directory: cwd }, error)
    throw new Error(`${label}\n${description}`, { cause: error })
  }
  ctx.ui.notify(`PR ${pr} · ${cwd}\n${presentPr(entries, pr)}\n${presentHistory(entries, pr)}`, 'info')
}

function requireJournal(cwd: string): string {
  const journal = findJournal(cwd)
  if (!journal) throw new Error(`No review is recorded in ${cwd}`)
  return journal
}

/** Whether the clone at `directory`, which may be gone, uses `journal`. */
function holds(directory: string, journal: string): boolean {
  try {
    return findJournal(directory) === journal
  } catch {
    return false
  }
}

async function detach(ctx: ExtensionCommandContext) {
  const { cwd } = ctx
  const journal = requireJournal(cwd)
  const effect = `This Git directory, with all its worktrees, starts again without history. The journal stays unchanged for the other copies: ${journalPath(journal)}\nTo undo, write ${journal} in the file omp-review-loop-v2 of the common Git directory`
  if (!(await ctx.ui.confirm(`Detach the Git directory of ${cwd}?`, effect))) return
  detachJournal(cwd, journal)
  ctx.ui.notify(`Detached. ${effect}`, 'info')
}

async function answerDecision(ctx: ExtensionCommandContext, reference: string, found: Source) {
  const { text, invalid } = presentDecision(openJournal(found.journal), reference)
  if (invalid !== undefined) {
    ctx.ui.notify(text, 'info')
    return
  }
  const choice = await ctx.ui.select(`${text}\nRecorded from: ${found.directory}`, ANSWERS)
  let ruling: Omit<RulingEvent, 'kind' | 'decision'>
  if (choice === 'Accept') ruling = { ruling: 'accepted' }
  else if (choice === 'Refuse') ruling = { ruling: 'refused' }
  else if (choice === 'Send back') {
    const instruction = await askText(ctx, `Instruction for ${reference}`)
    if (!instruction) return
    ruling = { ruling: 'returned', instruction }
  } else return
  const session = ctx.sessionManager.getSessionId()
  const admit = (entries: readonly Entry[]) => admitRuling(entries, reference, text, ruling, session)
  const clone = [ctx.cwd, found.directory].find((directory) => holds(directory, found.journal))
  // The journal can be answered without its clone, which then remembers nothing more.
  if (clone) recordEvent(clone, admit)
  else extendJournal(found.journal, admit)
  ctx.ui.notify(`${reference} ${ruling.ruling}. The agents read it in the state of the review loop`, 'info')
}

async function stepIn(ctx: ExtensionCommandContext, act: string, pr: number, cwd: string) {
  const journal = requireJournal(cwd)
  const state = `Repository: ${cwd}\n${presentPr(openJournal(journal), pr)}`
  const session = ctx.sessionManager.getSessionId()
  let request: Intervention
  if (act === 'hold' || act === 'stop' || act === 'instruct') {
    const text = await askText(ctx, `${act === 'instruct' ? 'Instruction for' : `Reason to ${act}`} PR ${pr}\n${state}`)
    if (!text) return
    request = { kind: 'intervention', pr, act, text }
  } else {
    let successor: string | undefined
    if (act === 'replace') {
      const named = await ctx.ui.input(`New orchestrator of PR ${pr}, by session. Leave empty for this one`, session)
      if (named === undefined) return
      successor = named.trim() || session
    }
    const effect = {
      resume: 'Lift every hold and stop, also from the orchestrator',
      remove: 'End the role of the orchestrator',
      replace: `Give the role to session ${successor}`,
    }[act as 'resume' | 'remove' | 'replace']
    if (!(await ctx.ui.confirm(`PR ${pr}: ${effect}?`, state))) return
    request =
      act === 'resume'
        ? { kind: 'intervention', pr, act, text: effect }
        : { kind: 'release', pr, reason: `${effect}, by the operator`, successor }
  }
  recordEvent(cwd, (entries, current) => {
    if (current !== journal) {
      throw new Error(`Another repository took ${cwd} while the PR was shown. Nothing was recorded`)
    }
    return admitIntervention(entries, request, session)
  })
  ctx.ui.notify(`PR ${pr}: ${act} recorded. The agents read it in the state of the review loop`, 'info')
}

const askText = async (ctx: ExtensionCommandContext, title: string) =>
  (await ctx.ui.editor(title, undefined, undefined, { promptStyle: true }))?.trim()
