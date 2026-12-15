"""Read machine load, measure what a command uses without delaying it, and journal it."""

import json
import os
import select
import signal
import sys
import time

# Machine readings are rates over about this window, not decaying averages:
# a command that just ended no longer counts against the next admission.
WINDOW_SECONDS = 2
MIN_WINDOW_SECONDS = 0.25
# Interval between samples of a running command's process tree.
SAMPLE_SECONDS = 2
USAGE_KEYS = ('admission', 'cpu_ms', 'max_rss_mib', 'peak_anon_mib', 'min_mem_available_gib', 'cancel')


def counters():
    """Return (time, idle CPU ticks, total CPU ticks, memory stall microseconds); unreadable values are None."""
    now = time.monotonic()
    try:
        with open('/proc/stat') as source:
            ticks = [int(value) for value in source.readline().split()[1:9]]
        idle, total = ticks[3] + ticks[4], sum(ticks)
    except (OSError, ValueError, IndexError):
        idle = total = None
    try:
        with open('/proc/pressure/memory') as source:
            stall = int(source.readline().split('total=')[1])
    except (OSError, ValueError, IndexError):
        stall = None
    return now, idle, total, stall


history = []


def window():
    """Return the oldest and newest samples spanning about WINDOW_SECONDS, waiting briefly for a first span."""
    history.append(counters())
    newest = history[-1][0]
    # Keep the newest sample at least one window old and drop stale ones.
    while len(history) > 1 and (newest - history[0][0] > 2 * WINDOW_SECONDS
                                or (len(history) > 2 and newest - history[1][0] >= WINDOW_SECONDS)):
        del history[0]
    span = newest - history[0][0]
    if span < MIN_WINDOW_SECONDS:
        time.sleep(MIN_WINDOW_SECONDS - span)
        history.append(counters())
    return history[0], history[-1]


def resources(pid=0):
    """Return available GiB, idle logical CPUs, memory pressure %, the CPUs pid may use and the machine's CPUs."""
    (start, idle_start, total_start, stall_start), (end, idle_end, total_end, stall_end) = window()
    machine = os.cpu_count() or 1
    idle = memory = None
    if None not in (idle_start, idle_end) and total_end > total_start:
        idle = machine * (idle_end - idle_start) / (total_end - total_start)
    if None not in (stall_start, stall_end) and end > start:
        memory = (stall_end - stall_start) / ((end - start) * 1e6) * 100
    return memory_available(), idle, memory, os.sched_getaffinity(pid), machine


def rounded(number, digits):
    return None if number is None else round(number, digits)


def memory_available():
    """Return MemAvailable in GiB, or None when it cannot be read."""
    try:
        with open('/proc/meminfo') as source:
            return next((int(line.split()[1]) / 1024**2 for line in source if line.startswith('MemAvailable:')), None)
    except (OSError, ValueError, IndexError):
        return None


def memory_kib(pid):
    """Return the anonymous resident KiB and the peak resident KiB of pid, zeros once it has gone."""
    anonymous = peak = 0
    try:
        with open(f'/proc/{pid}/status') as source:
            for line in source:
                if line.startswith('VmHWM:'):
                    peak = int(line.split()[1])
                elif line.startswith('RssAnon:'):
                    anonymous = int(line.split()[1])
                    break  # VmHWM precedes RssAnon.
    except (OSError, ValueError, IndexError):
        pass
    return anonymous, peak


def tree_memory_kib(root, exited):
    """Return the anonymous KiB summed over root's live tree and its largest peak resident KiB.

    Daemons reparented away are not counted. Return None as soon as exited() reports
    the command's exit, so a scan in progress never holds up its result.
    """
    try:
        names = os.listdir('/proc')
    except OSError:
        return None
    children = {}
    for name in names:
        if exited():
            return None
        if not name.isdigit():
            continue
        try:
            with open(f'/proc/{name}/stat', 'rb') as source:
                stat = source.read()
            # The command name may contain spaces or parentheses: fields resume after the last ')'.
            parent = int(stat[stat.rindex(b')') + 2:].split(None, 2)[1])
        except (OSError, ValueError, IndexError):
            continue
        children.setdefault(parent, []).append(int(name))
    anonymous = largest = 0
    pending = [root]
    while pending:
        if exited():
            return None
        pid = pending.pop()
        pending.extend(children.get(pid, ()))
        process_anonymous, process_peak = memory_kib(pid)
        anonymous, largest = anonymous + process_anonymous, max(largest, process_peak)
    return anonymous, largest


def sample(child, pidfd):
    """Sample the command's tree every SAMPLE_SECONDS until it exits; None when no sample completed."""
    watcher = select.poll()
    watcher.register(pidfd, select.POLLIN)

    def exited():
        return bool(watcher.poll(0))

    anonymous = largest = 0
    lowest = None
    sampled = False
    while (reading := tree_memory_kib(child, exited)) is not None:
        sampled = True
        anonymous, largest = max(anonymous, reading[0]), max(largest, reading[1])
        available = memory_available()
        if available is not None:
            lowest = available if lowest is None else min(lowest, available)
        # The pidfd becomes readable when the command exits; a signal resumes the poll.
        if watcher.poll(SAMPLE_SECONDS * 1000):
            break
    return (anonymous, largest, lowest) if sampled else None


def supervise(child, job):
    """Wait for the command and record what it used. Sampling never delays its completion."""
    try:
        pidfd = os.pidfd_open(child)
    except (AttributeError, OSError):
        pidfd = None  # Only the reaped usage is recorded.
    peaks = None
    if pidfd is not None:
        try:
            peaks = sample(child, pidfd)
        finally:
            os.close(pidfd)
    _, status, reaped = os.wait4(child, 0)
    # wait4 covers reaped processes only; a sampled worker that outlives the command still counts.
    largest = max(reaped.ru_maxrss, peaks[1] if peaks else 0)
    job.update(cpu_ms=round((reaped.ru_utime + reaped.ru_stime) * 1000), max_rss_mib=round(largest / 1024))
    if peaks:
        job['peak_anon_mib'] = round(peaks[0] / 1024)
        if peaks[2] is not None:
            job['min_mem_available_gib'] = round(peaks[2], 1)
    return os.waitstatus_to_exitcode(status)


def sender(pid):
    try:
        with open(f'/proc/{pid}/comm') as source:
            return ''.join(c if c.isprintable() else '?' for c in source.read().strip()[:128]) or None
    except OSError:
        return None


def cancellation(phase, signum, source=None):
    try:
        name = signal.Signals(signum).name
    except ValueError:
        name = str(signum)
    event = dict(phase=phase, signal=name)
    if source:
        event['sender'] = source
    return event


def record(runtime, job, code, finished, append):
    started = job.get('started', finished)
    event = {key: job[key] for key in ('pid', 'repo', 'command', 'kind')}
    if 'cpus' in job:
        event['cpu_count'] = len(job['cpus'])
    event.update(ended_at=time.time(), wait_ms=round((started - job['queued']) * 1000),
                 run_ms=round((finished - started) * 1000), exit_code=code)
    if job.get('waits'):
        event['wait_reasons'] = {key: round(seconds * 1000) for key, seconds in job['waits'].items()}
    event.update((key, job[key]) for key in USAGE_KEYS if key in job)
    try:
        append(runtime, (json.dumps(event, separators=(',', ':')) + '\n').encode())
    except OSError as error:
        # A logging failure must never turn a successful push into a retry.
        print(f'omp-heavy: cannot log timings: {error}', file=sys.stderr)
