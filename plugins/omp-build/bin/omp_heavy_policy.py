"""Parse deadlines and classify direct Git pushes conservatively."""

import math
import os
import select
import signal
import stat
import subprocess
import time
from pathlib import Path


def live_jobs(runtime, names, locked, open_lock, metadata):
    jobs = {}
    for name in names:
        try:
            fd = open_lock(runtime / name, os.O_RDONLY)
        except FileNotFoundError:
            continue
        try:
            if locked(fd):
                jobs[name] = metadata(fd)
        finally:
            os.close(fd)
    return jobs


def show_job(state, job, now, key, reason=''):
    elapsed = f'{max(0, now - job[key]):.1f}s' if key in job else '?'
    print(f"{state} pid={job.get('pid', '?')} {elapsed} {job.get('repo', '?')} | {job.get('command', '?')} {reason}".rstrip())


def watchdog(child, timeout):
    pidfd = os.pidfd_open(child)
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)

        def exited(deadline):
            while True:
                remaining = deadline - time.monotonic()
                try:
                    if poller.poll(math.ceil(max(0, min(remaining, 3600)) * 1000)):
                        return True
                except InterruptedError:
                    continue
                if remaining <= 0 or time.monotonic() >= deadline:
                    return False

        if exited(time.monotonic() + timeout):
            return None
        try:
            signal.pidfd_send_signal(pidfd, signal.SIGTERM)
        except ProcessLookupError:
            return None
        if exited(time.monotonic() + 2):
            return 'SIGTERM'
        try:
            signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            return 'SIGKILL'
        except ProcessLookupError:
            return 'SIGTERM'
    finally:
        os.close(pidfd)


def parse(args):
    timeouts = {'--exec-timeout': None, '--wait-timeout': None}
    while args and args[0].startswith('-'):
        flag = args.pop(0)
        if flag == '--':
            break
        if flag not in timeouts or not args:
            raise ValueError()
        value = float(args.pop(0))
        if not math.isfinite(value) or value <= 0 or value > 86400 * 365:
            raise ValueError()
        timeouts[flag] = value
    if not args or (args == ['status'] and any(value is not None for value in timeouts.values())):
        raise ValueError()
    return timeouts


def light_push(repository, tail):
    redirects = ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
                 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM')
    if any(key in os.environ for key in redirects):
        return False
    if any(arg == '--recurse-submodules' or
           (arg.startswith('--recurse-submodules=') and arg != '--recurse-submodules=no') for arg in tail):
        return False
    try:
        setting = subprocess.run(['git', 'config', '--get', 'push.recurseSubmodules'],
                                 capture_output=True, timeout=2)
        if setting.returncode not in (0, 1) or (setting.returncode == 0 and
                setting.stdout.strip().lower() not in (b'', b'no', b'false')):
            return False
    except (OSError, subprocess.SubprocessError):
        return False
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    try:
        fd = os.open(config / 'omp-heavy' / 'light-push-repos', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd) as source:
            info = os.fstat(source.fileno())
            if (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and
                    not info.st_mode & 0o022 and info.st_size <= 65536):
                names = {name for line in source if (name := line.partition('#')[0].strip())}
                if repository().split(':', 1)[0] in names:
                    return True
    except (OSError, UnicodeError):
        pass
    try:
        hooks = subprocess.run(['git', 'hook', 'list', 'pre-push'], capture_output=True, timeout=2)
        if hooks.returncode not in (1, 129):
            return False
        result = subprocess.run(['git', 'rev-parse', '--git-path', 'hooks/pre-push'],
                                capture_output=True, timeout=2, check=True)
        path = os.fsdecode(result.stdout).removesuffix('\n')
        if not path or '\n' in path:
            return False
        try:
            info = os.stat(path)
        except FileNotFoundError:
            return True
        return not (stat.S_ISREG(info.st_mode) and os.access(path, os.X_OK))
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
