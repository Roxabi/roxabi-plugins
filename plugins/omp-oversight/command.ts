import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  admitAppointment,
  admitRuling,
  describe,
  describeLast,
  presentDecision,
  presentHistory,
  presentPr,
  reportRuling,
} from './cycle.ts'
import type { RulingEvent } from './events.ts'
import { type Entry, extendJournal, findJournal, journalPath, openJournal } from './journal.ts'
import { listReferences } from './registry.ts'

const USAGE =
  'Use /oversight alone to list the decisions that wait for you, or R001 to answer one. A PR number shows its history; replace before it gives its direction to another session. Add the directory of the repository when it is not this one'

const ANSWERS = [
  { label: 'Accept', description: 'The agents can apply it. This approves neither a PR nor a merge' },
  { label: 'Accept on a condition', description: 'You write the condition. The agents apply the decision with it' },
  { label: 'Refuse', description: 'It cannot be applied. The work continues without it' },
  { label: 'Send back', description: 'It cannot be applied. You write an instruction for the agents' },
]
const LABELS = { accepted: 'Accept', refused: 'Refuse', returned: 'Send back' }

type Ruling = Omit<RulingEvent, 'kind' | 'decision'>

/** The only way to answer a decision without an agent, or to replace an orchestrator: agents cannot run a command. */
export function registerOperator(pi: ExtensionAPI) {
  // Neither a command nor a click starts a turn, and the sessions that wait may be in other processes: this agent
  // tells them.
  const tell = (recorded: string | undefined) => {
    if (!recorded) return
    pi.sendMessage(
      { customType: 'oversight', content: recorded, display: true },
      { deliverAs: 'nextTurn', triggerTurn: true },
    )
  }
  pi.registerCommand('oversight', {
    description:
      'Operator: lists waiting decisions; R001 answers one; <PR> shows its history; replace <PR> gives its direction to another session',
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main' || !ctx.hasUI) throw new Error('Only the operator can use this command')
      const command = args.trim()
      let recorded: string | undefined
      if (!command) recorded = await answerListed(ctx)
      else if (/^R\d+$/i.test(command)) {
        const reference = command.toUpperCase()
        recorded = await answerDecision(ctx, reference, findSource(reference))
      } else {
        const [, replace, pr, directory = '.'] = /^(replace\s+)?#?([1-9]\d*)(?:\s+(.+))?$/.exec(command) ?? []
        if (!pr) throw new Error(USAGE)
        const cwd = resolve(ctx.cwd, directory)
        if (replace) recorded = await replaceOrchestrator(ctx, Number(pr), cwd)
        else showHistory(ctx, Number(pr), cwd)
      }
      tell(recorded)
    },
  })
  // The operator clicked a decision that another extension shows, such as omp-identity in Tern.
  let opened: AbortController | undefined
  pi.events.on('omp-oversight:open', async (data) => {
    const { reference, ctx } = data as { reference: string; ctx: ExtensionContext }
    // The last click wins: the dialog of the previous one closes without an answer.
    opened?.abort()
    opened = new AbortController()
    const { signal } = opened
    try {
      const listed = reference === 'history'
      tell(await (listed ? answerListed(ctx, signal) : answerDecision(ctx, reference, findSource(reference), signal)))
    } catch (error) {
      ctx.ui.notify((error as Error).message, 'error')
    }
  })
}

/** What the agent of the current session does with what the operator recorded there. */
const explainDelivery = (session: string) =>
  `This is session ${session}. If it is named above, continue from there. Send this message, in full, to every other session named, with write agent://<address>: in agent://peers?all, the identifier of a session ends the name of its file. Tell the operator which ones you could not reach`

/** Where a decision was recorded. */
type Source = { journal: string; directory: string }

function findSource(reference: string): Source {
  const found = listReferences('open').find(({ number }) => number === Number(reference.slice(1)))
  if (!found) throw new Error(`${reference} is not a decision of this machine`)
  return found
}

/** What the operator reads when a view cannot use a journal. A view repairs nothing. */
const describeUnreadable = ({ journal, directory }: Source, error: unknown) => ({
  label: `Unreadable journal: ${journalPath(journal)}`,
  description: `Repository: ${directory}. ${(error as Error).message}. If a write was interrupted, have an agent read the state with oversight in this clone, then open this view again`,
})

/**
 * Shows the decisions that wait in every journal that holds a numbered one, then opens the one chosen. An unreadable
 * journal has its own line.
 */
async function answerListed(ctx: ExtensionContext, signal?: AbortSignal) {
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
    { signal },
  )
  const chosen = waiting.find(({ label }) => label === choice)
  if (chosen) return answerDecision(ctx, chosen.reference, chosen.source, signal)
  const warning = unreadable.find(({ label }) => label === choice)
  if (warning) ctx.ui.notify(`${warning.label}\n${warning.description}`, 'warning')
}

function viewReferences() {
  try {
    return listReferences('view')
  } catch (error) {
    throw new Error(
      `The waiting decisions cannot be listed. ${(error as Error).message}. If a write was interrupted, open any decision by its number, such as /oversight R001, then the list again`,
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

/** Returns what the agents must learn, or nothing when nothing was recorded. */
async function answerDecision(ctx: ExtensionContext, reference: string, found: Source, signal?: AbortSignal) {
  const { text, invalid } = presentDecision(openJournal(found.journal), reference)
  if (invalid !== undefined) {
    ctx.ui.notify(text, 'info')
    return
  }
  const choice = await ctx.ui.select(`${text}\nRecorded from: ${found.directory}`, ANSWERS, { signal })
  let ruling: Ruling
  if (choice === 'Accept') ruling = { ruling: 'accepted' }
  else if (choice === 'Refuse') ruling = { ruling: 'refused' }
  else if (choice === 'Accept on a condition' || choice === 'Send back') {
    const accepted = choice !== 'Send back'
    const title = `${accepted ? 'Condition' : 'Instruction'} for ${reference}`
    const instruction = (await ctx.ui.editor(title, undefined, { signal }, { promptStyle: true }))?.trim()
    if (!instruction) return
    ruling = { ruling: accepted ? 'accepted' : 'returned', instruction }
  } else return
  return recordRuling(ctx, reference, found, text, ruling).message
}

/**
 * Records the answer that the operator wrote to an agent. The agent only reports it: nothing is recorded until the
 * operator confirms it, with the decision in view.
 */
export async function relayAnswer(ctx: ExtensionContext, reference: string, ruling: Ruling, signal?: AbortSignal) {
  if (ctx.agent.kind !== 'main' || !ctx.hasUI) {
    throw new Error(`Only the operator can answer, and this session cannot ask them. Give them /oversight ${reference}`)
  }
  const found = findSource(reference)
  const { text, invalid } = presentDecision(openJournal(found.journal), reference)
  if (invalid !== undefined) throw new Error(`${reference} is no longer proposed: ${invalid}`)
  const answer = `${LABELS[ruling.ruling]}${ruling.instruction ? `${ruling.ruling === 'accepted' ? ' on this condition' : ''}: ${ruling.instruction}` : ''}`
  const choice = await ctx.ui.select(
    `${text}\nRecorded from: ${found.directory}\nYour answer, as the agent understood it: ${answer}`,
    [
      { label: 'Record it', description: 'The agents follow it. This approves neither a PR nor a merge' },
      { label: 'Cancel', description: 'Nothing is recorded, and the decision still waits' },
    ],
    // The dialog can open while the operator types: Enter alone must record nothing.
    { initialIndex: 1, signal },
  )
  if (choice !== 'Record it')
    throw new Error(`The operator did not confirm the answer to ${reference}. Nothing was recorded`)
  return recordRuling(ctx, reference, found, text, ruling)
}

/** `shown` is the text of the decision that the operator answered. `message` is what the agents must learn. */
function recordRuling(ctx: ExtensionContext, reference: string, { journal }: Source, shown: string, ruling: Ruling) {
  const session = ctx.sessionManager.getSessionId()
  const entries = extendJournal(journal, (known) => admitRuling(known, reference, shown, ruling, session))
  ctx.ui.notify(`${reference} ${ruling.ruling}. This session tells the agents concerned`, 'info')
  return { message: `${reportRuling(entries, reference)}\n${explainDelivery(session)}`, ...describeLast(entries) }
}

/** Like `answerDecision`, returns what the agents must learn. */
async function replaceOrchestrator(ctx: ExtensionCommandContext, pr: number, cwd: string) {
  const journal = requireJournal(cwd)
  const state = `Repository: ${cwd}\n${presentPr(openJournal(journal), pr)}`
  const session = ctx.sessionManager.getSessionId()
  const named = await ctx.ui.input(`New orchestrator of PR ${pr}, by session. Leave empty for this one`, session)
  if (named === undefined) return
  const orchestrator = named.trim() || session
  if (!(await ctx.ui.confirm(`PR ${pr}: give its direction to session ${orchestrator}?`, state))) return
  if (findJournal(cwd) !== journal) {
    throw new Error(`Another repository took ${cwd} while the PR was shown. Nothing was recorded`)
  }
  const entries = extendJournal(journal, (known) => admitAppointment(known, pr, orchestrator, session))
  ctx.ui.notify(`PR ${pr}: session ${orchestrator} directs it. This session tells the agents concerned`, 'info')
  return `The operator gave the direction of PR ${pr} to session ${orchestrator}\nRepository: ${cwd}\n${presentPr(entries, pr)}\n${explainDelivery(session)}`
}
