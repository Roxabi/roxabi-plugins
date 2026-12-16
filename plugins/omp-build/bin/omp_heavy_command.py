"""Classify a validation, allocate its CPU budget and supervise the foreground command."""

import errno
import json
import os
import re
import signal
import sys
import time
from collections import Counter
from pathlib import Path
from runpy import run_path

# Load the readings companion without adding the whole bin directory to sys.path.
usage = run_path(str(Path(__file__).resolve().with_name('omp_heavy_usage.py')))
policy = run_path(str(Path(__file__).resolve().with_name('omp_heavy_policy.py')))

CANCEL_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
# Each additional slot: minimum logical CPUs on the machine, minimum available GiB.
LIMITS = ((8, 12), (16, 20))
# Memory stall share (PSI some, percent of the sampling window) that blocks a further
# slot and halves the first grant. Memory comes first: exhausting it harms every session.
MEMORY_PRESSURE_LIMIT = 1
# CPU only slows commands down: a further command needs this many idle logical CPUs.
MIN_IDLE_CPUS = 2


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


def memory_limit(available, pressure, ram):
    """Return a wait reason key and text, or two empty strings when memory allows."""
    if available is None or available < ram:
        return 'ram', f'RAM: need {ram} GiB available'
    if pressure is None or pressure >= MEMORY_PRESSURE_LIMIT:
        return 'memory_pressure', f'RAM: need memory pressure below {MEMORY_PRESSURE_LIMIT}%'
    return '', ''


def allocation(active, sample, now, ramp):
    """Return (wait key, wait text, CPU IDs). Empty key and text grant the IDs to the FIFO head."""
    active = list(active)
    available, idle, pressure, allowed, machine = sample
    if len(active) > len(LIMITS):
        return 'slots', 'limit: all slots busy', ()
    if any('started' not in job or not job.get('cpus') for job in active):
        return 'drain', 'ramp: waiting for a slot without a CPU budget to drain', ()

    # Leave room for another validation, except on hosts that can run only one.
    cap = (machine + 1) // 2 if machine >= LIMITS[0][0] else machine
    held = Counter(cpu for job in active for cpu in job['cpus'])
    if not active:
        # Never strand the first command, even when telemetry is missing. Only a
        # memory shortage shrinks it: fewer CPUs start fewer workers.
        budget = min(cap, len(allowed))
        if memory_limit(available, pressure, LIMITS[0][1])[0]:
            budget = max(1, budget // 2)
        return '', '', grant(allowed, held, budget)

    # Compare with the machine, not the caller's mask: a narrowed caller shares its CPUs.
    minimum, ram = LIMITS[len(active) - 1]
    if machine < minimum:
        return 'machine', f'CPU limit: need {minimum} logical CPUs', ()
    key, reason = memory_limit(available, pressure, ram)
    if key:
        return key, reason, ()
    if idle is None or idle < MIN_IDLE_CPUS:
        return 'cpu', f'CPU: need {MIN_IDLE_CPUS} idle CPUs', ()
    remaining = max(job['started'] for job in active) + ramp - now
    if remaining > 0:
        return 'ramp', f'ramp: {remaining:.1f}s', ()

    free = sum(1 for cpu in allowed if not held[cpu])
    budget = min(cap, len(allowed), max(1, free, int(idle)))
    return '', '', grant(allowed, held, budget)


def grant(allowed, held, budget):
    # CPUs no validation holds come first, then the least shared ones.
    return sorted(sorted(allowed, key=lambda cpu: (held[cpu], cpu))[:budget])


def describe(args):
    """Return a safe display label and whether the entire invocation is known to be light."""
    exe = os.path.basename(args[0])
    label = exe
    tail = args[1:]
    if exe == 'git' and 'push' in tail:
        return 'git push', tail[:1] == ['push'] and policy['light_push'](args[0], repository, tail)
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


def run(args, slot, job, exec_timeout, child_mask):
    child = stop = None
    state = {'reaped': False}
    try:
        peaks = usage['launch_reading']()
        child = os.fork()
        if child == 0:
            launch(args, slot, job, child_mask)
        stop = usage['sample'](child, peaks)
        return usage['supervise'](child, job, peaks, stop, exec_timeout, CANCEL_SIGNALS, state)
    finally:
        if stop is not None:
            stop.set()
        if child and not state['reaped']:
            try:
                os.kill(child, signal.SIGKILL)
                os.wait4(child, 0)
            except (ProcessLookupError, ChildProcessError):
                pass
        while signal.sigtimedwait(CANCEL_SIGNALS, 0) is not None:
            pass


class Cancelled(Exception):
    pass


class WaitTimeout(Exception):
    pass


def check_cancel():
    """Collect a pending blocked cancellation deterministically without async handlers."""
    info = signal.sigtimedwait(CANCEL_SIGNALS, 0)
    if info is not None:
        raise Cancelled(info.si_signo, usage['sender'](info.si_pid))


def pause(seconds):
    """Sleep between admission checks and name the process that cancels a waiting command."""
    # Signals stay blocked throughout waiting. Only a zero-timeout poll collects
    # them: a blocking sigtimedwait interrupted past its deadline (for example
    # by SIGSTOP then SIGCONT) returns an unset siginfo in CPython.
    end = time.monotonic() + max(0.0, seconds)
    check_cancel()
    while True:
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.05, remaining))
        check_cancel()


def execute(args, runtime, acquire, append, wait_timeout=None, exec_timeout=None):
    os.environ.pop('OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB', None)
    label, light = describe(args)
    job = dict(pid=os.getpid(), repo=display_label(repository()), command=display_label(label),
               kind='light' if light else 'heavy', queued=time.monotonic())
    # Keep cancellation signals blocked across waiting, admission, supervision, slot
    # release, and journaling so no async exception can tear ownership or cleanup.
    initial_mask = signal.pthread_sigmask(signal.SIG_BLOCK, CANCEL_SIGNALS)
    slot = None
    try:
        try:
            if light:
                job['started'] = job['queued']
            else:
                slot = acquire(runtime, job, wait_timeout)
                check_cancel()
            code = run(args, slot, job, exec_timeout, initial_mask)
        except WaitTimeout:
            code = 124
            job['cancel'] = dict(phase='waiting', reason='wait_timeout')
        except Cancelled as error:
            code = -error.args[0]
            job['cancel'] = usage['cancellation']('waiting', *error.args)
        else:
            if code < 0:
                job['cancel'] = usage['cancellation']('running', -code)
        finished = time.monotonic()
        if slot is not None:
            # A surviving descendant may still hold this slot. Never advertise the
            # finished command's PID as a cancellation target.
            os.ftruncate(slot, 0)
            os.close(slot)
            slot = None
        usage['record'](runtime, job, code, finished, append)
    finally:
        if slot is not None:
            os.ftruncate(slot, 0)
            os.close(slot)
        for sig in CANCEL_SIGNALS:
            signal.signal(sig, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_SETMASK, initial_mask)
    if code < 0:
        if -code not in (signal.SIGKILL, signal.SIGSTOP):
            signal.signal(-code, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code
