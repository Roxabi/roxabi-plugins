"""Observe the shared slots off the hot path. Only the owning supervisor publishes memory."""

import json
import os
import time

SAMPLE_SECONDS = 5


class Monitor:
    def __init__(self, slot, snapshot, resources, append):
        self.slot = slot
        self.snapshot = snapshot
        self.resources = resources
        self.append = append
        self.next_log = time.monotonic() + SAMPLE_SECONDS
        self.pending = None
        self.peak = 0

    def observe(self, child, tree):
        """Sampler thread: remember a tree sample. Slot locks and machine readings only when logging."""
        if tree is not None:
            self.peak = max(self.peak, tree)
            self.pending = tree, self.peak
        now = time.monotonic()
        if now < self.next_log:
            return
        self.next_log = now + SAMPLE_SECONDS
        try:
            active, waiting = self.snapshot()
            running = [j for j in active if j.get('cpus') and 'started' in j and 'pid' in j]
            # The oldest live foreground job is the only reporter for this group.
            if not running or min(running, key=lambda j: j['started'])['pid'] != child:
                return
            available, idle, pressure, _, machine = self.resources()
            readings = [dict(pid=j['pid'], cpu_count=len(j['cpus']), anon_mib=j.get('anon_mib'),
                             peak_anon_mib=j.get('peak_anon_mib')) for j in running]
            self.append(dict(sampled_at=time.time(), available_gib=available, idle_cpus=idle,
                             memory_pressure=pressure, machine=machine, waiting=waiting, running=readings))
        except OSError:
            # Missing /proc access or a full log must not interrupt memory accounting.
            return

    def apply(self, child):
        """Only the supervisor writes, serialized with wait4 and slot release."""
        reading = self.pending
        try:
            published = json.loads(os.pread(self.slot, 8192, 0))
            if published.get('pid') != child:
                return  # The child has not yet replaced the registration marker.
            published['anon_mib'], published['peak_anon_mib'] = reading
            # One overwrite; whitespace prevents old trailing JSON when the reading shrinks.
            os.pwrite(self.slot, json.dumps(published, separators=(',', ':')).encode().ljust(8192), 0)
        except (OSError, ValueError):
            # A telemetry failure must not interrupt supervision.
            pass
        if self.pending is reading:
            self.pending = None
