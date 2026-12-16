"""One ordering for the passive preview and the locked admission decision."""

import errno
import fcntl
import json
import os
import stat
import time
from pathlib import Path
from runpy import run_path

priority = run_path(str(Path(__file__).resolve().with_name('omp_heavy_priority.py')))
QUEUE_NAME = 'omp-heavy.queue'
TICKET_PREFIX = priority['PREFIX']


def open_lock(path, flags=os.O_RDWR | os.O_CREAT):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink > 1:
        os.close(fd)
        raise OSError(errno.EINVAL, 'expected a private regular file', path)
    return fd


def try_lock(fd, mode=fcntl.LOCK_EX):
    try:
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EAGAIN):
            raise
        return False
    return True


def metadata(fd):
    # Locks, not the metadata, are authoritative. Old clients leave an empty file.
    try:
        return json.loads(os.pread(fd, 8192, 0))
    except (ValueError, UnicodeError):
        return {}


def ticket_names(runtime):
    return (name for name in os.listdir(runtime) if name.startswith(TICKET_PREFIX))


def waiting(runtime):
    """Only admissions and priority writes may probe locks or reap abandoned tickets."""
    jobs = {}
    for name in ticket_names(runtime):
        path = runtime / name
        try:
            fd = open_lock(path, os.O_RDONLY)
        except FileNotFoundError:
            continue
        try:
            if try_lock(fd, fcntl.LOCK_SH):
                path.unlink(missing_ok=True)
            else:
                jobs[name] = metadata(fd)
        finally:
            os.close(fd)
    return jobs


def order(jobs, rules):
    # An already waiting older binary still uses lexical FIFO. Drain through
    # the last such ticket in arrival order, even during a rolling upgrade.
    legacy = max((name for name, job in jobs.items() if not job.get('priority_v')), default='')
    for name, job in jobs.items():
        job['priority'] = rules.label(name, job) if job.get('priority_v') else 'legacy'

    def rank(name):
        if name <= legacy:
            return 0, name
        return (2 if jobs[name]['priority'] == 'normal' else 1), name

    return sorted(jobs, key=rank)


def rules_for(runtime):
    return priority['Policy'](runtime, open_lock)


def attempt(runtime, queue, name, admit):
    # Serialize selection through admission with registrations and promotions.
    # Never hold the guard while waiting for capacity or sleeping between attempts.
    if not try_lock(queue):
        return None, 'fifo'
    try:
        jobs = waiting(runtime)
        rules = rules_for(runtime)
        names = order(jobs, rules)
        if not names or names[0] != name:
            return None, 'fifo'

        def still_first():
            # Grants and new tickets require this lock, but time can pass and
            # a launcher can exit. Reapply the same order used for selection.
            if jobs[name]['priority'] not in ('repo', 'delegated'):
                return True
            rules.now = time.monotonic()
            return order(jobs, rules)[0] == name

        slot, reason = admit(still_first)
        if slot is not None:
            (runtime / name).unlink()
        return slot, reason
    finally:
        fcntl.flock(queue, fcntl.LOCK_UN)


def change(runtime, args):
    if args == ['whoami']:
        return rules_for(runtime).change(args, {})
    queue = open_lock(runtime / QUEUE_NAME)
    try:
        fcntl.flock(queue, fcntl.LOCK_EX)
        return rules_for(runtime).change(args, waiting(runtime))
    finally:
        os.close(queue)
