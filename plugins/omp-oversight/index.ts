import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { registerOperator } from './command.ts'
import { registerDisplay } from './display.ts'
import { registerTool } from './tool.ts'

// OMP runs the factory again for each subagent, on the same module instance.
let explained = false

export default function oversightExtension(pi: ExtensionAPI) {
  if (process.env.OMP_REVIEW_LOOP === '0') {
    registerTool(pi)
    registerOperator(pi)
    registerDisplay(pi)
    return
  }
  if (explained) return
  explained = true
  console.warn(
    'omp-oversight: inactive, nothing registered. The current review loop is not disabled in this session; start OMP with OMP_REVIEW_LOOP=0 to use this one.',
  )
}
