"""Classify a validation, allocate its CPU budget and supervise the foreground command."""

import errno
import json
import os
import re
import signal
import sys
import time
from pathlib import Path

CANCEL_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
# Each additional slot: minimum CPUs, minimum available GiB, maximum CPU PSI (exclusive).
LIMITS = ((8, 12, 20), (16, 20, 10))


def lock_snapshot():
    """Observe exclusive flocks without competing with an admission for a free slot."""
    held = set()
    with open('/proc/locks') as source:
        for line in source:
            fields = line.split()
            # Blocked requests have an extra '->' before the lock type.
            if len(fields) < 8:
                raise OSError(errno.EIO, 'invalid /proc/locks record')
            if fields[1] == 'FLOCK' and fields[3] == 'WRITE':
                held.add(fields[5])

    # /proc/locks uses the superblock device. A subvolume (notably Btrfs)
    # can report a different device for the same inode through fstat.
    devices = {}
    with open('/proc/self/mountinfo', 'rb') as mounts:
        for line in mounts:
            fields = line.split(None, 3)
            if len(fields) < 3:
                raise OSError(errno.EIO, 'invalid /proc/self/mountinfo record')
            devices[fields[0]] = fields[2]

    def locked(fd):
        info = os.fstat(fd)
        major, minor = os.major(info.st_dev), os.minor(info.st_dev)
        with open(f'/proc/self/fdinfo/{fd}', 'rb') as source:
            mount = next((line.split(b':', 1)[1].strip() for line in source if line.startswith(b'mnt_id:')), None)
        if devices.get(mount) != b'%d:%d' % (major, minor):
            raise OSError(errno.ENOTSUP, 'cannot verify lock device against its mount')
        # The original owner PID can be gone while a descendant retains the fd.
        return f'{major:02x}:{minor:02x}:{info.st_ino}' in held

    return locked


def pressure_limit(sample, ram, cpu):
    available, cpu_pressure, memory_pressure, _ = sample
    if available is None or available < ram:
        return f'RAM: need {ram} GiB available'
    if memory_pressure is None or memory_pressure >= 1:
        return 'RAM: need memory pressure below 1%'
    if cpu_pressure is None or cpu_pressure >= cpu:
        return f'CPU: need pressure below {cpu}%'
    return ''


def allocation(active, sample, now, ramp):
    """Return a wait reason or the CPU IDs available to the FIFO head."""
    if len(active) > len(LIMITS):
        return 'limit: all slots busy', ()
    if any('started' not in job or not job.get('cpus') for job in active):
        return 'ramp: waiting for a slot without a CPU budget to drain', ()

    allowed = sample[3]
    cores = len(allowed)
    # Leave room for another validation, except on hosts that can run only one.
    budget = (cores + 1) // 2 if cores >= LIMITS[0][0] else cores
    if not active:
        # Never strand the first command, even when telemetry is missing.
        if pressure_limit(sample, *LIMITS[0][1:]):
            budget = max(1, budget // 2)
        return '', sorted(allowed)[:budget]

    minimum, ram, cpu = LIMITS[len(active) - 1]
    if cores < minimum:
        return f'CPU limit: need {minimum} logical CPUs', ()
    reason = pressure_limit(sample, ram, cpu)
    if reason:
        return reason, ()
    remaining = max(job['started'] for job in active) + ramp - now
    if remaining > 0:
        return f'ramp: {remaining:.1f}s', ()

    free = allowed.difference(*(job['cpus'] for job in active))
    if not free:
        return 'CPU: all allowed CPUs assigned', ()
    if len(active) == 1 and cores >= LIMITS[1][0]:
        # Keep a third of the remaining IDs for a possible third validation.
        budget = min(budget, max(1, len(free) * 2 // 3))
    return '', sorted(free)[:budget]


def describe(args):
    """Return a safe display label and whether the entire invocation is known to be light."""
    exe = os.path.basename(args[0])
    label = exe
    tail = args[1:]
    if exe == 'git' and 'push' in tail:
        return 'git push', False
    if exe == 'bun' and os.environ.get('OMP_BUILD_HEAVY_PUSH') == '1':
        return 'feature push', False
    if exe in ('bash', 'sh') and tail in (['scripts/product/validate.sh'], ['./scripts/product/validate.sh']):
        return 'product validation', True
    if not tail and args[0] in ('scripts/product/validate.sh', './scripts/product/validate.sh'):
        return 'product validation', True
    if exe in ('bun', 'npm', 'pnpm', 'yarn', 'bunx', 'npx'):
        if tail[:1] in (['run'], ['exec']):
            tail = tail[1:]
        if tail in (['lint'], ['typecheck']):
            return f'{exe} {tail[0]}', True
        if tail[:1] in (['test'], ['vitest'], ['jest']):
            label = f'{exe} {tail[0]}'
            exe, tail = tail[0], tail[1:]
        else:
            for task in ('validate:full', 'production-read:replay', 'test:coverage', 'test:e2e', 'coverage'):
                if tail[:1] == [task]:
                    return f'{exe} {task}', False
            return exe, False
    if exe in ('test', 'vitest', 'jest', 'pytest'):
        if tail[:1] == ['run']:
            tail = tail[1:]
        if tail[:1] == ['--']:
            tail = tail[1:]
        # Unrecognised options, globs, directories and full suites stay in the queue.
        targeted = bool(tail) and all(
            not item.startswith('-') and not any(c in item for c in '*?[]{}')
            and re.search(r'(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|/)test_[^/]+\.py|_test\.py)$', item)
            for item in tail
        )
        return label, targeted
    return exe, False


def repository():
    cwd = Path.cwd()
    for directory in (cwd, *cwd.parents):
        marker = directory / '.git'
        if marker.is_dir():
            return directory.name
        if marker.is_file():
            # A linked worktree's directory usually names the branch, not the repository.
            with marker.open(errors='replace') as source:
                gitdir = Path(source.readline(4096).strip().removeprefix('gitdir: '))
            if gitdir.parent.name == 'worktrees' and gitdir.parent.parent.name == '.git':
                return f'{gitdir.parent.parent.parent.name}:{directory.name}'
            return directory.name
    return cwd.name or '/'


def display_label(text):
    return ''.join(c if c.isprintable() else '?' for c in text[:128])


def launch(args, slot, job, mask):
    # Execute in the process advertised by status. execvp preserves the caller's
    # inheritable descriptors as well as the slot passed through to Git hooks.
    try:
        for sig in CANCEL_SIGNALS:
            signal.signal(sig, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        if slot is not None:
            os.set_inheritable(slot, True)
            os.environ['OMP_HEAVY_LOCK_FD'] = str(slot)
            job['pid'] = os.getpid()
            job['started'] = time.monotonic()
            os.pwrite(slot, json.dumps(job).encode(), 0)
        os.execvp(args[0], args)
    except OSError as error:
        print(f'omp-heavy: {error}', file=sys.stderr, flush=True)
        os._exit(127 if error.errno == errno.ENOENT else 126)


def run(args, slot, job):
    def forward(signum, frame):
        if child:
            try:
                os.kill(child, signum)
            except ProcessLookupError:
                pass  # The foreground process has already exited.

    # A cancellation during fork must reach the command, not the waiter's handler.
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, CANCEL_SIGNALS)
    child = os.fork()
    if child == 0:
        launch(args, slot, job, mask)
    for sig in CANCEL_SIGNALS:
        signal.signal(sig, forward)
    signal.pthread_sigmask(signal.SIG_SETMASK, mask)
    _, status = os.waitpid(child, 0)
    child = 0
    return os.waitstatus_to_exitcode(status)


class Cancelled(Exception):
    pass


def cancel(signum, frame):
    raise Cancelled(signum)


def execute(args, runtime, acquire, record):
    os.environ.pop('OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB', None)
    label, light = describe(args)
    job = dict(pid=os.getpid(), repo=display_label(repository()), command=display_label(label),
               kind='light' if light else 'heavy', queued=time.monotonic())
    slot = None
    try:
        if light:
            job['started'] = job['queued']
        else:
            for sig in CANCEL_SIGNALS:
                signal.signal(sig, cancel)
            slot = acquire(runtime, job)
        code = run(args, slot, job)
    except Cancelled as error:
        code = -error.args[0]
    finished = time.monotonic()
    if slot is not None:
        # A surviving descendant may still hold this slot. Never advertise the
        # finished command's PID as a cancellation target.
        os.ftruncate(slot, 0)
        os.close(slot)
    record(runtime, job, code, finished)
    if code < 0:
        if -code not in (signal.SIGKILL, signal.SIGSTOP):
            signal.signal(-code, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code
