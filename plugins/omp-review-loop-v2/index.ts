import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { registerHold } from './hold.ts'
import { attachPast, detachClone } from './past.ts'
import { registerReviewLoop } from './tool.ts'

// OMP runs the factory again for each subagent, on the same module instance.
let explained = false

export default function reviewLoopV2Extension(pi: ExtensionAPI) {
  if (process.env.OMP_REVIEW_LOOP === '0') {
    pi.registerCommand('review-loop-v2', {
      description:
        'Review history of this clone: attach <journal file or former path of the clone>, or detach to start without history',
      async handler(args, ctx) {
        if (ctx.agent.kind !== 'main') throw new Error('Operator command only')
        const [, command, source] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? []
        if (command === 'attach' && source) {
          ctx.ui.notify(`Attached ${attachPast(ctx.cwd, source)}`, 'info')
        } else if (command === 'detach' && !source) {
          const former = detachClone(ctx.cwd)
          ctx.ui.notify(
            `Detached: this clone starts without history.${former ? ` Former journal: ${former}` : ''}`,
            'info',
          )
        } else {
          throw new Error('Use attach <journal file or former path of the clone>, or detach')
        }
      },
    })
    registerReviewLoop(pi)
    registerHold(pi)
    return
  }
  if (explained) return
  explained = true
  console.warn(
    'omp-review-loop-v2: inactive, nothing registered. The current review loop is not disabled in this session; start OMP with OMP_REVIEW_LOOP=0 to use V2.',
  )
}
