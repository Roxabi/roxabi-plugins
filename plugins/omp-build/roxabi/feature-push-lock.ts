import { spawn } from 'node:child_process'

export type GitResult = { code: number; stdout: string; stderr: string }

export async function pushWithInheritedLock(cwd: string, args: string[]): Promise<GitResult> {
  const fd = Number(process.env.OMP_HEAVY_LOCK_FD)
  if (!Number.isSafeInteger(fd) || fd < 3) {
    return { code: 1, stdout: '', stderr: 'omp-heavy did not supply the validation lock descriptor' }
  }
  // Bun closes unlisted descriptors at spawn. Keep the lock in Git and its hooks
  // even when the Feature CLI is terminated while a hook is still running.
  const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe', fd] })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8').on('data', (text: string) => {
    stdout += text
  })
  child.stderr?.setEncoding('utf8').on('data', (text: string) => {
    stderr += text
  })
  const { promise, resolve, reject } = Promise.withResolvers<number | null>()
  child.once('error', reject)
  child.once('close', resolve)
  const code = await promise
  return { code: code ?? 1, stdout, stderr }
}
