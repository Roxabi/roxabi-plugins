import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

// A review needs a commit that the clone holds. These have the same name in every repository, and need no process.
const person = 'Test <test@example.com> 0 +0000'
function object(n: number) {
  const body = `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor ${person}\ncommitter ${person}\n\ncommit ${n}\n`
  return `commit ${body.length}\0${body}`
}

export const commit = (n: number) => createHash('sha1').update(object(n)).digest('hex')

export function addCommit(repo: string, n: number) {
  const name = commit(n)
  const directory = join(repo, '.git', 'objects', name.slice(0, 2))
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, name.slice(2)), deflateSync(object(n)))
}

/** Adds commits 1 to 9. */
export const addCommits = (repo: string) => {
  for (let n = 1; n <= 9; n++) addCommit(repo, n)
}
