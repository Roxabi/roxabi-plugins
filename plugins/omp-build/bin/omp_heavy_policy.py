"""Parse deadlines and classify direct Git pushes conservatively."""

import math
import os
import signal
import stat
import subprocess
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


def expire(child, timed_out, killed, done):
    if done.is_set():
        return
    try:
        os.kill(child, signal.SIGTERM)
    except ProcessLookupError:
        return
    timed_out.set()
    if not done.wait(2):
        try:
            os.kill(child, signal.SIGKILL)
            killed.set()
        except ProcessLookupError:
            pass


def parse(args):
    timeouts = {'--exec-timeout': None, '--wait-timeout': None}
    while args and args[0].startswith('-'):
        flag = args.pop(0)
        if flag == '--':
            break
        if flag not in timeouts or not args:
            raise ValueError()
        value = float(args.pop(0))
        if not math.isfinite(value) or value <= 0:
            raise ValueError()
        timeouts[flag] = value
    if not args or (args == ['status'] and any(value is not None for value in timeouts.values())):
        raise ValueError()
    return timeouts


def light_push(repository):
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    try:
        fd = os.open(config / 'omp-heavy' / 'light-push-repos', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd) as source:
            info = os.fstat(source.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022:
                names = {name for line in source if (name := line.partition('#')[0].strip())}
                if repository().split(':', 1)[0] in names:
                    return True
    except (OSError, UnicodeError):
        pass
    try:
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
