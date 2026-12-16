"""One ordering for the passive preview and the locked admission decision."""

import errno
import fcntl
import json
import os
import secrets
import stat
from collections import Counter
from pathlib import Path
from runpy import run_path

priority = run_path(str(Path(__file__).resolve().with_name('omp_heavy_priority.py')))
QUEUE_NAME = 'omp-heavy.queue'
TICKET_PREFIX = priority['PREFIX']
FAIRNESS_STATE = 'omp-heavy.fairness.json'
FAIRNESS_MAX_CLONES = 64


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


def active_jobs(slots, exclude=None):
    """Inspect active slot metadata under the queue lock without disturbing excluded fds."""
    active = []
    for fd in slots:
        if fd == exclude:
            continue
        if try_lock(fd):
            fcntl.flock(fd, fcntl.LOCK_UN)
        else:
            active.append(metadata(fd))
    return active


def _non_negative_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def read_fairness(runtime):
    """Read bounded per-clone admission recency for round-robin tie-breaking."""
    try:
        fd = open_lock(Path(runtime) / FAIRNESS_STATE, os.O_RDONLY)
    except FileNotFoundError:
        return {'seq': 0, 'clones': {}, 'exists': False}
    try:
        with os.fdopen(fd, 'r') as stream:
            state = json.load(stream)
        if (not isinstance(state, dict)
                or not _non_negative_int(state.get('seq'))
                or not isinstance(state.get('clones'), dict)
                or any(not isinstance(key, str) or not _non_negative_int(val) or val > state['seq']
                       for key, val in state['clones'].items())):
            raise ValueError('invalid fairness state')
        return {'seq': state['seq'], 'clones': dict(state['clones']), 'exists': True}
    except (ValueError, UnicodeError) as error:
        raise OSError('invalid fairness state') from error


def record_fairness(runtime, job):
    """Persist per-clone admission recency atomically under the queue lock."""
    clone = job.get('clone') if isinstance(job, dict) else None
    state = read_fairness(runtime)
    if not isinstance(clone, str):
        if not state['exists']:
            return
        key = ''
    else:
        key = clone
    seq = state['seq'] + 1
    clones = dict(state['clones'])
    clones[key] = seq
    if len(clones) > FAIRNESS_MAX_CLONES:
        clones = dict(sorted(clones.items(), key=lambda item: item[1])[-FAIRNESS_MAX_CLONES:])
    path = Path(runtime) / FAIRNESS_STATE
    temp = Path(runtime) / (FAIRNESS_STATE + '.' + secrets.token_hex(16))
    fd = open_lock(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump({'seq': seq, 'clones': clones}, stream, separators=(',', ':'))
            stream.write('\n')
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def order(jobs, rules, active=(), fairness=None):
    # An already waiting older binary still uses lexical FIFO. Drain through
    # the last such ticket in arrival order, even during a rolling upgrade.
    legacy = max((name for name, job in jobs.items() if not job.get('priority_v')), default='')
    # A waiting pre-fairness (#1129) binary still uses strict priority-FIFO.
    # Drain normal waiters through the last such ticket in arrival order so
    # mixed binaries never deadlock waiting on each other.
    pre_fair = max(
        (name for name, job in jobs.items() if job.get('priority_v') and not job.get('fairness_v')),
        default='',
    )
    for name, job in jobs.items():
        job['priority'] = rules.label(name, job) if job.get('priority_v') else 'legacy'

    active_counts = Counter(
        job['clone'] for job in active
        if isinstance(job, dict) and isinstance(job.get('clone'), str)
    )
    clones = fairness.get('clones', {}) if isinstance(fairness, dict) else {}

    def plain_rank(name):
        if name <= legacy:
            return 0, name
        return (2 if jobs[name]['priority'] == 'normal' else 1), name

    def fair_rank(name):
        if name <= legacy:
            return 0, 0, 0, 0, name
        job = jobs[name]
        if job['priority'] != 'normal':
            return 1, 0, 0, 0, name
        if name <= pre_fair:
            return 2, 0, 0, 0, name
        clone = job.get('clone')
        if isinstance(clone, str):
            share = active_counts[clone]
            recent = clones.get(clone, 0)
        else:
            share = 0
            recent = clones.get('', 0)
        return 2, 1, share, recent, name

    ordered = sorted(jobs, key=fair_rank)
    plain_normal = [name for name in sorted(jobs, key=plain_rank) if jobs[name]['priority'] == 'normal']
    if plain_normal:
        rank_in_plain = {name: idx for idx, name in enumerate(plain_normal)}
        max_plain_seen = -1
        for name in ordered:
            if jobs[name]['priority'] != 'normal':
                jobs[name]['fairness_deferred'] = False
                continue
            idx = rank_in_plain[name]
            jobs[name]['fairness_deferred'] = idx < max_plain_seen
            if idx > max_plain_seen:
                max_plain_seen = idx
    else:
        for job in jobs.values():
            job['fairness_deferred'] = False
    return ordered


def rules_for(runtime):
    return priority['Policy'](runtime, open_lock)


def attempt(runtime, queue, slots, name, admit):
    # Serialize selection through admission with registrations and promotions.
    # Never hold the guard while waiting for capacity or sleeping between attempts.
    if not try_lock(queue):
        return None, 'fifo'
    try:
        admitted_job = [None]

        def selected(exclude_slot=None):
            # Cancellation, expiry and process exit do not acquire this lock.
            # A pre-sample selection is only permission to measure capacity.
            jobs = waiting(runtime)
            rules = rules_for(runtime)
            fairness = read_fairness(runtime)
            active = active_jobs(slots, exclude=exclude_slot)
            names = order(jobs, rules, active, fairness)
            if not names or names[0] != name:
                reason = 'fairness' if jobs.get(name, {}).get('fairness_deferred') else 'fifo'
                return False, reason
            admitted_job[0] = jobs[name]
            return True, ''

        ok, wait_reason = selected()
        if not ok:
            return None, wait_reason
        slot, reason = admit(selected)
        if slot is not None:
            (runtime / name).unlink()
            try:
                record_fairness(runtime, admitted_job[0])
            except OSError:
                pass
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
