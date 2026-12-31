import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { summarize } from './cycle.ts'
import { labelIn, openJournal, readLabel } from './journal.ts'
import { listClones } from './registry.ts'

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
    const asked = repos.map((clone) => ({
      ...clone,
      journal: attempt(() => readLabel(labelIn(clone.repo))),
      here: clone.repo === head?.repo,
      whole: !tree,
    }))
    // The session can also work in another clone than that of its directory.
    const others = (attempt(() => listClones(session)) ?? [])
      .filter(({ journal }) => !asked.some((clone) => clone.journal === journal))
      .map(({ journal, directory }) => ({ journal, project: basename(directory), here: false, whole: false }))
    const shown = [...asked, ...others].flatMap(({ journal, project, here, whole }) => {
      const entries = journal && attempt(() => openJournal(journal, 'view'))
      return entries ? [{ journal, project, here, whole, ...summarize(entries, session, head?.sha) }] : []
    })
    const decisions = shown.flatMap(({ journal, project, whole, waiting }) =>
      waiting
        .filter(({ own }) => own || whole)
        .map(({ id, own: _, ...card }) => ({
          id: `${journal.slice(-12)}:${id}:${id}`,
          card: {
            ...card,
            binding: createHash('sha256').update(`${journal}:${id}`).digest('hex').slice(0, 32),
            project,
            delegated: false,
          },
        })),
    )
    request.result = {
      version: 1,
      // The number of a PR says nothing without its repository: the one that the session shows.
      pr: shown.find(({ here }) => here)?.followed,
      ids: decisions.map(({ id }) => id),
      // A card names a PR. A decision taken before the first review is only counted.
      cards: decisions.flatMap(({ card }) => (card.pr ? [card] : [])),
      missing: 0,
    }
  })
}

/** Nothing for what cannot be read: a display is not where to report it, `/oversight` lists it. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {}
}
