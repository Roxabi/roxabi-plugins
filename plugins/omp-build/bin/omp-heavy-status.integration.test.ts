import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, type Running, settle, start, twoSlots, wrapper } from './omp-heavy-test-fixture'

const statusSetup = [
  'import builtins, os, runpy, sys',
  "main = runpy.run_path(sys.argv[1])['main']",
  "main.__globals__['resources'] = lambda pid=0: (12, 8, 0, set(range(8)), 8)",
  "main.__globals__['RAMP_SECONDS'] = 0",
  "sys.argv = [sys.argv[1], 'status']",
]

it.skipIf(process.platform !== 'linux').each([1, 2])(
  'leaves a free slot available for exclusive acquisition during status snapshot %i',
  async (snapshot) => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-passive-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], twoSlots)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const free = join(root, 'omp-heavy.lock.1')
      const probe = [
        ...statusSetup,
        // At the end of the observation, any shared probe lock would still
        // prevent the contender from taking the free slot until close().
        'original_close = os.close',
        `free = os.stat(${JSON.stringify(free)})`,
        `remaining = ${snapshot}`,
        'def close(fd):',
        '    global remaining',
        '    if os.path.samestat(os.fstat(fd), free):',
        '        remaining -= 1',
        '        if remaining == 0:',
        "            print('probe paused', flush=True)",
        '            sys.stdin.readline()',
        '    original_close(fd)',
        'os.close = close',
        'sys.exit(main())',
      ].join('\n')
      const status = start(root, root, ['-I', '-c', probe, wrapper], {}, 'python3')
      children.push(status)
      await status.waitFor('stdout', 'probe paused\n')

      const acquire = [
        'import fcntl, os, sys',
        'fd = os.open(sys.argv[1], os.O_RDWR)',
        'fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
        "print('exclusive acquired', flush=True)",
        'sys.stdin.readline()',
      ].join('\n')
      const contender = start(root, root, ['-I', '-c', acquire, free], {}, 'python3')
      children.push(contender)
      await contender.waitFor('stdout', 'exclusive acquired\n')
      contender.child.stdin.end('release\n')
      expect((await contender.closed).code).toBe(0)
      status.child.stdin.end('continue\n')
      expect((await status.closed).code).toBe(0)
      expect(status.stdout).toContain('1 running, 0 waiting')
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'reports a lock inherited by a descendant after its original owner exits',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-inherited-status-'))
    const children: Running[] = []
    try {
      // The supervisor never holds the lock; it waits for the lock-taker to exit
      // before signalling readiness, and controls the descendant through pipes.
      const script = [
        'import fcntl, os, sys',
        'ready_r, ready_w = os.pipe()',
        'release_r, release_w = os.pipe()',
        'done_r, done_w = os.pipe()',
        'owner = os.fork()',
        'if owner == 0:',
        '    os.close(ready_r); os.close(release_w); os.close(done_r)',
        '    fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)',
        '    fcntl.flock(fd, fcntl.LOCK_EX)',
        '    descendant = os.fork()',
        '    if descendant == 0:',
        '        os.close(ready_w)',
        "        os.dup2(os.open('/dev/null', os.O_WRONLY), 1)",
        '        os.dup2(1, 2)',
        '        os.read(release_r, 1)',
        '        os.close(fd)',
        "        os.write(done_w, b'd')",
        '        os._exit(0)',
        '    os.write(ready_w, str(descendant).encode())',
        '    os._exit(0)',
        'os.close(ready_w); os.close(release_r); os.close(done_w)',
        'descendant = os.read(ready_r, 32)',
        'os.waitpid(owner, 0)',
        "print('owner exited, descendant ' + descendant.decode(), flush=True)",
        'sys.stdin.readline()',
        "os.write(release_w, b'x')",
        'os.read(done_r, 1)',
      ].join('\n')
      const holder = start(root, root, ['-I', '-c', script, join(root, 'omp-heavy.lock')], {}, 'python3')
      children.push(holder)
      await holder.waitFor('stdout', 'owner exited, descendant ')
      const status = start(root, root, ['status'], twoSlots)
      children.push(status)
      expect((await status.closed).code).toBe(0)
      expect(status.stdout).toContain('1 running, 0 waiting')
      expect(status.stdout).toMatch(/^RUN pid=\? .*cpus=\?$/m)
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      const after = start(root, root, ['status'], twoSlots)
      children.push(after)
      expect((await after.closed).code).toBe(0)
      expect(after.stdout).toContain('0 running, 0 waiting')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux').each(['subvolume', 'missing mount', 'missing mount ID', 'denied mount table'])(
  'never reports a held slot as free when the device cannot be verified: %s',
  async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-mount-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], twoSlots)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      // Model the same inode on a different superblock. Another mount has the
      // file's device number, so matching any mount instead of its ID is wrong.
      const script = [
        ...statusSetup,
        'import io',
        `scenario = ${JSON.stringify(scenario)}`,
        `slot = os.stat(${JSON.stringify(join(root, 'omp-heavy.lock'))})`,
        'major, minor = os.major(slot.st_dev), os.minor(slot.st_dev)',
        'original_open = builtins.open',
        'def open_file(path, *args, **kwargs):',
        "    if path == '/proc/locks':",
        "        return io.StringIO(f'1: FLOCK ADVISORY WRITE 42 {major:02x}:{minor + 1:02x}:{slot.st_ino} 0 EOF\\n')",
        "    if path == '/proc/self/mountinfo':",
        "        if scenario == 'denied mount table':",
        "            raise PermissionError('synthetic denial')",
        "        rows = f'7 1 {major}:{minor} / /other rw - tmpfs tmpfs rw\\n'",
        "        if scenario != 'missing mount':",
        "            rows += f'8 1 {major}:{minor + 1} / /runtime rw - btrfs /dev/disk rw\\n'",
        '        return io.BytesIO(rows.encode())',
        "    if str(path).startswith('/proc/self/fdinfo/'):",
        "        return io.BytesIO(b'pos:\\t0\\n' if scenario == 'missing mount ID' else b'mnt_id:\\t8\\n')",
        '    return original_open(path, *args, **kwargs)',
        'builtins.open = open_file',
        'sys.exit(main())',
      ].join('\n')
      const status = start(root, root, ['-I', '-c', script, wrapper], {}, 'python3')
      children.push(status)
      expect((await status.closed).code).toBe(1)
      expect(status.stderr).toContain('omp-heavy: status unavailable:')
      expect(status.stdout).toBe('')
      holder.child.stdin.end('release')
      expect((await holder.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
)

it.skipIf(process.platform !== 'linux')('fails closed when kernel lock observation is denied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-denied-status-'))
  const children: Running[] = []
  try {
    const script = [
      ...statusSetup,
      'original_open = builtins.open',
      'def open_file(path, *args, **kwargs):',
      "    if path == '/proc/locks':",
      "        raise PermissionError('synthetic denial')",
      '    return original_open(path, *args, **kwargs)',
      'builtins.open = open_file',
      'sys.exit(main())',
    ].join('\n')
    const status = start(root, root, ['-I', '-c', script, wrapper], {}, 'python3')
    children.push(status)
    expect((await status.closed).code).toBe(1)
    expect(status.stderr).toContain('omp-heavy: status unavailable:')
    expect(status.stdout).not.toMatch(/\b(?:ready|idle)\b/i)
    expect(status.stdout).not.toContain('0 running')
  } finally {
    await settle(children, root)
  }
})
