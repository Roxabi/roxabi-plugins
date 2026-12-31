import { createHash } from 'node:crypto'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { summarize } from './cycle.ts'
import { type Entry, labelIn, openJournal, readLabel } from './journal.ts'

/** What another extension of the session, such as omp-identity, asks in order to show it. It checks the reply. */
interface Request {
  /** Each `repo` is the Git directory shared by the worktrees of a clone. */
  repos: readonly { repo: string; project: string }[]
  /** Set when only the work of this session is shown, rather than whole repositories. */
  tree?: string
  sessionId?: string
  /** Where the session works. */
  head?: { repo: string; sha?: string }
  /** Set here, before the emission returns. */
  result?: unknown
}

export function registerDisplay(pi: ExtensionAPI) {
  pi.events.on('omp-oversight:projection', (data) => {
    const request = data as Request
    const { repos, tree, sessionId: session = '', head } = request
    const shown = repos.flatMap(({ repo, project }) => {
      const found = readRepository(repo)
      if (!found) return []
      const { followed, waiting } = summarize(found.entries, session, repo === head?.repo ? head.sha : undefined)
      return [{ ...found, repo, project, followed, waiting: waiting.filter(({ own }) => own || !tree) }]
    })
    const decisions = shown.flatMap(({ journal, project, waiting }) =>
      waiting.map(({ id, at, reference, decision, prs }) => ({
        id: `${journal.slice(-12)}:${id}:${id}`,
        card: {
          reference,
          pr: prs.at(-1),
          goal: decision,
          at,
          binding: createHash('sha256').update(`${journal}:${id}`).digest('hex').slice(0, 32),
          project,
          delegated: false,
        },
      })),
    )
    request.result = {
      version: 1,
      pr: shown.find(({ repo }) => repo === head?.repo)?.followed,
      ids: decisions.map(({ id }) => id),
      // A card names a PR. A decision taken before the first review is only counted.
      cards: decisions.flatMap(({ card }) => (card.pr ? [card] : [])),
      missing: 0,
    }
  })
}

/** Nothing for a journal that cannot be read: a display is not where to report it, `/oversight` lists it. */
function readRepository(repo: string): { journal: string; entries: Entry[] } | undefined {
  try {
    const journal = readLabel(labelIn(repo))
    return journal ? { journal, entries: openJournal(journal, 'view') } : undefined
  } catch {}
}
