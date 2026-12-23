"""Read machine load, measure what a command uses without delaying it, and journal it."""

import json
import os
import signal
import sys
import threading
import time

# Machine readings are rates over about this window, not decaying averages:
# a command that just ended no longer counts against the next admission.
WINDOW_SECONDS = 2
MIN_WINDOW_SECONDS = 0.25
# Interval between samples of a running command's process tree. The first intervals
# are shorter: a command of one second must not be judged on its startup alone.
SAMPLE_SECONDS = 2
FIRST_SAMPLE_SECONDS = 0.25
USAGE_KEYS = ('repository', 'admission', 'estimate', 'cpu_ms', 'max_rss_mib',
              'peak_anon_mib', 'min_mem_available_gib', 'cancel')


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


def note_available(peaks):
    available = memory_available()
    if available is not None and (peaks['lowest'] is None or available < peaks['lowest']):
        peaks['lowest'] = available


def launch_reading():
    """Read, just before fork, the memory the command starts with (this process's, which the fork shares)."""
    anonymous, largest = memory_kib(os.getpid())
    peaks = dict(anonymous=anonymous, largest=largest, lowest=None)
    note_available(peaks)
    return peaks


def refresh(active):
    """Replace each running command's published reading, up to SAMPLE_SECONDS old, with a new one."""
    for peer in active:
        if 'pid' in peer:
            peer['anon_mib'] = scan(peer['pid'], dict(anonymous=0, largest=0), threading.Event()) or 0


def scan(root, peaks, stop):
    """Fold one sample of root's live tree into peaks. Daemons reparented away are not counted.

    Each process's peak counts as soon as it is read; the tree's anonymous sum counts
    once the scan completes. stop abandons the scan. Returns that sum in MiB, or None
    if the scan is abandoned.
    """
    try:
        names = os.listdir('/proc')
    except OSError:
        return
    children = {}
    for name in names:
        if stop.is_set():
            return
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
    anonymous, pending = 0, [root]
    while pending:
        if stop.is_set():
            return
        pid = pending.pop()
        pending.extend(children.get(pid, ()))
        process_anonymous, process_peak = memory_kib(pid)
        anonymous += process_anonymous
        peaks['largest'] = max(peaks['largest'], process_peak)
    peaks['anonymous'] = max(peaks['anonymous'], anonymous)
    return anonymous // 1024


def sample(child, peaks, monitor=None):
    """Sample the command's tree on a thread, off its completion path.

    Start it while cancellations are blocked: the thread inherits the mask, so they reach
    the main thread that forwards them. Set the returned event to stop it.
    """
    stop = threading.Event()

    def loop():
        next_scan = time.monotonic()
        interval = FIRST_SAMPLE_SECONDS
        while not stop.is_set():
            tree = None
            if time.monotonic() >= next_scan:
                tree = scan(child, peaks, stop)
                note_available(peaks)
                next_scan += interval
                interval = min(SAMPLE_SECONDS, interval * 2)
            if monitor and not stop.is_set():
                monitor.observe(child, tree)
            wake = min(next_scan, monitor.next_log) if monitor else next_scan
            stop.wait(max(0.05, wake - time.monotonic()))

    threading.Thread(target=loop, name='omp-heavy-usage', daemon=True).start()
    return stop


def supervise(child, job, peaks, stop, timeout, cancel_signals, state, monitor=None):
    """Own all signaling and reaping, with cancellation taking priority over deadlines."""
    started = time.monotonic()
    deadline = None if timeout is None else started + timeout
    kill_deadline = None
    timeout_signals = set()
    forwarded_sigterm = False

    def reap():
        pid, status, usage = os.wait4(child, os.WNOHANG)
        if pid:
            state['reaped'] = True
            return status, usage
        return None

    def send(signum):
        try:
            os.kill(child, signum)
            return True
        except ProcessLookupError:
            return False

    while True:
        result = reap()
        if result is not None:
            break
        while True:
            info = signal.sigtimedwait(cancel_signals, 0)
            if info is None:
                break
            # Do not send a second SIGTERM while the timeout's own SIGTERM grace is in flight.
            if signal.SIGTERM in timeout_signals and info.si_signo == signal.SIGTERM:
                continue
            if info.si_signo == signal.SIGTERM:
                forwarded_sigterm = True
            send(info.si_signo)
        next_deadline = kill_deadline if kill_deadline is not None else deadline
        now = time.monotonic()
        if next_deadline is not None and now >= next_deadline:
            result = reap()
            if result is not None:
                break
            if kill_deadline is not None:
                if send(signal.SIGKILL):
                    timeout_signals.add(signal.SIGKILL)
                kill_deadline = None
            elif deadline is not None:
                deadline = None
                if forwarded_sigterm:
                    kill_deadline = time.monotonic() + 2
                elif send(signal.SIGTERM):
                    timeout_signals.add(signal.SIGTERM)
                    kill_deadline = time.monotonic() + 2
            continue
        # Same thread as slot release; skipped once the child has been reaped.
        if monitor is not None and monitor.pending is not None:
            monitor.apply(child)
        step = 0.01 if now - started < 0.2 else 0.05
        if next_deadline is not None:
            step = min(step, max(0, next_deadline - now))
        time.sleep(step)
    status, reaped = result
    stop.set()
    # wait4 covers reaped processes only; a sampled worker that outlives the command still counts.
    largest = max(reaped.ru_maxrss, peaks['largest'])
    job.update(cpu_ms=round((reaped.ru_utime + reaped.ru_stime) * 1000), max_rss_mib=round(largest / 1024),
               peak_anon_mib=round(peaks['anonymous'] / 1024))
    if peaks['lowest'] is not None:
        job['min_mem_available_gib'] = round(peaks['lowest'], 1)
    code = os.waitstatus_to_exitcode(status)
    if os.WIFSIGNALED(status) and os.WTERMSIG(status) in timeout_signals:
        job['cancel'] = dict(phase='running', signal=signal.Signals(os.WTERMSIG(status)).name, reason='exec_timeout')
        return 124
    return code


def sender(pid):
    try:
        with open(f'/proc/{pid}/comm', encoding='utf-8', errors='replace') as source:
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
