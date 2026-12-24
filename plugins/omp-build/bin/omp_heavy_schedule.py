"""One memory admission policy for the queue, passive previews and replay."""

RESERVE_MIB = 7 * 1024
PRESSURE_LIMIT = 1  # PSI some, percent
HEAVY_SLOTS = 4
TINY_PEAK_MIB = 256


def reservation(job):
    # A worker pool can shrink and grow again. Never forget a live overshoot.
    return max(job['estimate']['peak_mib'], job.get('peak_anon_mib', 0), job.get('anon_mib', 0))


def tiny(job):
    return job['estimate']['source'] == 'history' and reservation(job) <= TINY_PEAK_MIB


def decide(active, job, sample, now, ramp, profiles):
    """Return a wait key, its explanation and the candidate's memory estimate."""
    available, _, pressure, allowed, _ = sample
    if any('started' not in peer or not peer.get('estimate') for peer in active):
        return 'drain', 'ramp: waiting for slot metadata', {}

    estimate = profiles.estimate(job, len(allowed), active)
    # MemAvailable already excludes current usage. Reserve only the possible increase.
    outstanding = sum(reservation(peer) - peer.get('anon_mib', 0) for peer in active)
    required = RESERVE_MIB + outstanding + estimate['peak_mib']
    estimate.update(growth_mib=outstanding, required_mib=required)
    small = tiny({'estimate': estimate})
    heavy = [peer for peer in active if not tiny(peer)]
    if small:
        if len(heavy) < len(active):
            return 'slots', 'limit: tiny lane busy', estimate
        if len(active) >= HEAVY_SLOTS + 1:
            return 'slots', 'limit: all slots busy', estimate
    elif len(heavy) >= HEAVY_SLOTS:
        return 'slots', 'limit: all heavy slots busy', estimate
    elif len(heavy) == HEAVY_SLOTS - 1 and estimate['source'] != 'history':
        return 'slots', 'limit: fourth needs a measured job', estimate

    # No bypass for a first or tiny job: neither has an affinity cap to fall back on.
    if available is None or available * 1024 < required:
        return 'ram', f'RAM: need {required / 1024:.2f} GiB available', estimate
    if pressure is None or pressure >= PRESSURE_LIMIT:
        return 'memory_pressure', f'RAM: need memory pressure below {PRESSURE_LIMIT}%', estimate
    if heavy and not small:
        remaining = max(peer['started'] for peer in heavy) + ramp - now
        if remaining > 0:
            return 'ramp', f'ramp: {remaining:.1f}s', estimate
    return '', '', estimate
