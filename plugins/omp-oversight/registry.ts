import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { withDatabase } from './journal.ts'
import { stateDirectory } from './state.ts'

/** The numbers given to decisions on this machine. The decisions themselves are in the journals. */
const registryPath = () => join(stateDirectory(), 'decisions.sqlite')

/**
 * Gives the next number, such as `R001`, to a decision of `journal`, taken by `session` from `directory`.
 * Call it once the decision is admitted, before it is recorded: an interruption then loses the number.
 */
export function assignReference(journal: string, directory: string, session: string): string {
  mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 })
  return withDatabase('decision registry', registryPath(), 'create', (db) =>
    db
      .transaction(() => {
        // AUTOINCREMENT never gives a number again.
        db.run(
          'CREATE TABLE IF NOT EXISTS decisions (number INTEGER PRIMARY KEY AUTOINCREMENT, journal TEXT NOT NULL, directory TEXT NOT NULL, session TEXT NOT NULL)',
        )
        const { lastInsertRowid } = db.run('INSERT INTO decisions (journal, directory, session) VALUES (?, ?, ?)', [
          journal,
          directory,
          session,
        ])
        return `R${String(lastInsertRowid).padStart(3, '0')}`
      })
      .immediate(),
  )
}

/** Where each decision of the machine was recorded, oldest first. Creates nothing, and with `view` writes nothing. */
export function listReferences(mode: 'view' | 'open'): { number: number; journal: string; directory: string }[] {
  if (!existsSync(registryPath())) return []
  return withDatabase('decision registry', registryPath(), mode, (db) =>
    db
      .query<{ number: number; journal: string; directory: string }, []>(
        'SELECT number, journal, directory FROM decisions ORDER BY number',
      )
      .all(),
  )
}

/** The journals where `session` took a decision, each with the last directory it was taken from. Writes nothing. */
export function listClones(session: string): { journal: string; directory: string }[] {
  if (!existsSync(registryPath())) return []
  return withDatabase('decision registry', registryPath(), 'view', (db) =>
    db
      .query<{ journal: string; directory: string }, [string]>(
        'SELECT journal, directory, MAX(number) FROM decisions WHERE session = ? GROUP BY journal',
      )
      .all(session),
  )
}
