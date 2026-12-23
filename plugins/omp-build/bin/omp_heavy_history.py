"""Learn memory demand from completed commands without trusting partial runs as successes."""

import json
import math
import os
from collections import OrderedDict, deque

LOG_NAME = 'omp-heavy.timings.jsonl'
LOG_MAX_BYTES = 5_000_000
MIN_SAMPLES = 5
WINDOW = 64
MAX_KEYS = 512


def records(runtime, open_lock, offsets=None):
    """Follow complete lines across rename rotation; leave a partial tail for the next poll."""
    positions = {} if offsets is None else offsets
    seen = set()
    streams = []
    # Open the current file before the archive, and both before reading. A rotation in
    # between then shows the same file twice; the opposite order would skip that file.
    for name in (LOG_NAME, LOG_NAME + '.1'):
        try:
            streams.append(os.fdopen(open_lock(runtime / name, os.O_RDONLY, exact_private=True), 'rb'))
        except OSError:
            # Absent, unsafe or unreadable logs must not prevent a cold start.
            continue
    for stream in reversed(streams):
        try:
            with stream:
                info = os.fstat(stream.fileno())
                identity = info.st_dev, info.st_ino
                if identity in seen:
                    continue
                seen.add(identity)
                end = info.st_size
                start = positions.get(identity, 0)
                if start > end:
                    start = 0
                if start < end - LOG_MAX_BYTES:
                    stream.seek(end - LOG_MAX_BYTES - 1)
                    stream.readline(LOG_MAX_BYTES + 1)
                elif start:
                    stream.seek(start)
                while stream.tell() < end:
                    line = stream.readline(end - stream.tell())
                    if not line.endswith(b'\n'):
                        break
                    positions[identity] = stream.tell()
                    if len(line) > 16384:
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, RecursionError):
                        continue
                    if isinstance(row, dict):
                        yield row
        except OSError:
            continue
    for identity in positions.keys() - seen:
        del positions[identity]


def untrained(width):
    return min(10240, max(4096, width * 768))


def key(job, width):
    """Name what a peak describes. Without a Git clone, nothing identifies the repository."""
    clone, repo, command = job.get('clone'), job.get('repo'), job.get('command')
    if (all(isinstance(text, str) and text for text in (clone, repo, command)) and not repo.startswith(':')):
        # A deleted clone's inode can be reused: the name tells its successor apart.
        return clone, repo.partition(':')[0], command, width


def p95(values):
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


class Profile:
    def __init__(self):
        self.completed = deque(maxlen=WINDOW)
        self.floor = 0

    def observe(self, peak, complete):
        # A partial run proves a lower bound, never how little a full run can use.
        # Only a complete measurement can close 1/8 of the gap to a lower peak.
        if complete:
            self.completed.append(peak)
            self.floor = (7 * self.floor + peak) // 8
        self.floor = max(self.floor, peak)


class Profiles:
    def __init__(self):
        self.runs = OrderedDict()

    def add(self, row):
        code, end = row.get('exit_code'), row.get('ended_at')
        if (row.get('kind') != 'heavy' or type(code) is not int
                or type(end) not in (int, float) or not 0 < end < math.inf):
            return
        width, peak, duration = row.get('cpu_count'), row.get('peak_anon_mib'), row.get('run_ms')
        if (any(type(n) is not int for n in (width, peak, duration)) or not 1 <= width <= 65536
                or not 1 <= peak <= 2**30 or not 0 < duration <= 86_400_000):
            return
        label = key(row, width)
        if not label:
            return
        # Sampling can miss a short spike. The kernel records the largest process exactly.
        largest = row.get('max_rss_mib')
        if type(largest) is int and largest <= 2**30:
            peak = max(peak, largest)
        if label not in self.runs:
            if len(self.runs) == MAX_KEYS:
                self.runs.popitem(last=False)
            self.runs[label] = Profile()
        self.runs.move_to_end(label)
        self.runs[label].observe(peak, code == 0 and 'cancel' not in row and duration >= 1000)

    def estimate(self, job, width, active=()):
        label = key(job, width)
        profile = self.runs.get(label)
        completed = profile.completed if profile else ()
        count = len(completed)
        peak = p95(completed) if completed else 0
        if count < MIN_SAMPLES:
            # Blend out the prior one complete run at a time. Never discount a
            # measured peak or qualify for the tiny lane while still learning.
            peak += math.ceil(max(0, untrained(width) - peak) * (MIN_SAMPLES - count) / MIN_SAMPLES)
        if profile:
            peak = max(peak, profile.floor)
        for peer in active:
            if label and key(peer, len(peer.get('cpus') or ())) == label:
                peak = max(peak, peer.get('peak_anon_mib', 0), peer.get('anon_mib', 0))
        return dict(peak_mib=peak, source='history' if count >= MIN_SAMPLES else 'default', samples=count)


class Journal:
    """One cursor per waiter. Only the head of the queue reads new observations."""

    def __init__(self, runtime, open_lock):
        self.runtime = runtime
        self.open_lock = open_lock
        self.offsets = {}
        self.profiles = Profiles()

    def refresh(self):
        for row in records(self.runtime, self.open_lock, self.offsets):
            self.profiles.add(row)
        return self.profiles
