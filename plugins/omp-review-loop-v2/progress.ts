/** In the order the failed corrections of one cycle require them. */
const STEP_BACKS = ['diagnosis', 'assessment', 'opinion'] as const

export type StepBack = (typeof STEP_BACKS)[number]

/** What the journal records, oldest first. */
export type Fact =
  /** `answers` names the refusals this review's commit corrects; empty when there are none. */
  | { type: 'review'; review: string; answers: readonly string[] }
  | { type: 'verdict'; review: string; verdict: 'approved' | 'refused' }
  /** An opinion filed on a refusal, required or not: its answer is due. */
  | { type: 'opinion'; review: string }
  /** A step back completed on a refusal. An opinion counts once answered, not when requested or filed. */
  | { type: 'step-back'; review: string; stepBack: StepBack }

export interface Standing {
  /** Failed corrections since the last independent opinion. */
  n: number
  /** Step backs to complete before a correction of this review can itself be reviewed. */
  due: readonly StepBack[]
}

export interface Progress extends Standing {
  verdict: 'pending' | 'approved' | 'refused'
}

/**
 * What a correction inherits from the refusals it answers: the highest `n` and every step back still due.
 * Throws when an answer is not a known refusal, so a caller can check a correction before recording it.
 */
export function inherit(progress: ReadonlyMap<string, Progress>, answers: readonly string[]): Standing {
  const parents = answers.map((answer) => {
    const parent = progress.get(answer)
    if (parent?.verdict !== 'refused') throw new Error(`Review ${answer} is not a recorded refusal`)
    return parent
  })
  return {
    n: Math.max(0, ...parents.map((parent) => parent.n)),
    due: STEP_BACKS.filter((step) => parents.some((parent) => parent.due.includes(step))),
  }
}

/**
 * Derives the progress of every review from the recorded facts alone.
 * A review reads its direct parents when its verdict falls; a later step back on a parent does not reach it.
 */
export function deriveProgress(facts: readonly Fact[]): Map<string, Progress> {
  const progress = new Map<string, Progress>()
  const pending = new Map<string, readonly string[]>()

  for (const fact of facts) {
    const { review } = fact
    if (fact.type === 'review') {
      if (pending.has(review) || progress.has(review)) throw new Error(`Review ${review} is recorded twice`)
      inherit(progress, fact.answers)
      pending.set(review, fact.answers)
    } else if (fact.type === 'verdict') {
      const answers = pending.get(review)
      if (!answers) throw new Error(`Review ${review} is not awaiting a verdict`)
      pending.delete(review)
      progress.set(
        review,
        fact.verdict === 'approved'
          ? { verdict: 'approved', n: 0, due: [] }
          : refuse(inherit(progress, answers), answers),
      )
    } else {
      const refusal = progress.get(review)
      if (refusal?.verdict !== 'refused') throw new Error(`Review ${review} is not a recorded refusal`)
      if (fact.type === 'opinion') {
        progress.set(review, {
          ...refusal,
          due: STEP_BACKS.filter((step) => step === 'opinion' || refusal.due.includes(step)),
        })
        continue
      }
      // An opinion restarts the count but, like any step back, completes only itself.
      progress.set(review, {
        verdict: 'refused',
        n: fact.stepBack === 'opinion' ? 0 : refusal.n,
        due: refusal.due.filter((step) => step !== fact.stepBack),
      })
    }
  }

  for (const [review, answers] of pending) progress.set(review, { verdict: 'pending', ...inherit(progress, answers) })
  return progress
}

function refuse(inherited: Standing, answers: readonly string[]): Progress {
  // A refusal that answers nothing starts a chain: no correction has failed yet.
  if (answers.length === 0) return { verdict: 'refused', n: 0, due: [] }
  const n = inherited.n + 1
  // Every third failure closes a cycle, even in a history without opinions; an unanswered one stays due.
  const required = STEP_BACKS[(n - 1) % STEP_BACKS.length]
  return { verdict: 'refused', n, due: STEP_BACKS.filter((step) => step === required || inherited.due.includes(step)) }
}
