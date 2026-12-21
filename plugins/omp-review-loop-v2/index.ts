import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

// OMP runs the factory again for each subagent, on the same module instance.
let explained = false

export default function reviewLoopV2Extension(_pi: ExtensionAPI) {
  if (process.env.OMP_REVIEW_LOOP === '0') return
  if (explained) return
  explained = true
  console.warn(
    'omp-review-loop-v2: inactive, nothing registered. The current review loop is not disabled in this session; start OMP with OMP_REVIEW_LOOP=0 to use V2.',
  )
}
