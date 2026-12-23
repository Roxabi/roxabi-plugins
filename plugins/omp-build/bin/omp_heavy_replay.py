"""Counterfactual replay of heavy arrivals. No execution, tickets or journal writes."""

import heapq
import math
from statistics import median


def number(value):
    return type(value) in (float, int) and 0 <= value < 2**53


def workload(rows, reserve):
    for index, row in enumerate(rows):
        if row.get('kind') != 'heavy' or not all(number(row.get(k)) for k in ('ended_at', 'wait_ms', 'run_ms')):
            continue
        end = round(row['ended_at'] * 1000)
        duration = row['run_ms']
        begin = end - duration
        cpu = row.get('cpu_ms')
        demand = cpu / duration if duration and number(cpu) else 1
        low = row.get('min_mem_available_gib')
        peak = row.get('peak_anon_mib')
        yield dict(pid=index, clone=row.get('clone'), repo=row.get('repo'), command=row.get('command'), row=row,
                   arrival=begin - row['wait_ms'], begin=begin, end=end, demand=demand,
                   measured=peak if type(peak) is int and 0 < peak <= 2**30 else None,
                   risk=low < reserve if number(low) else None)


def metrics(jobs, p95):
    events = [(job['begin'], 1) for job in jobs] + [(job['end'], -1) for job in jobs]
    current = fourth = peak = busy = 0
    for clock, change in sorted(events):
        if not current:
            start = clock
        current += change
        peak = max(peak, current)
        fourth += change > 0 and current == 4
        if not current:
            busy += clock - start
    span = max(j['end'] for j in jobs) - min(j['arrival'] for j in jobs) if jobs else 0
    return dict(wait_p95_ms=p95([j['begin'] - j['arrival'] for j in jobs]) if jobs else None,
                e2e_p95_ms=p95([j['end'] - j['arrival'] for j in jobs]) if jobs else None,
                throughput_per_hour=round(len(jobs) * 3600000 / span, 3) if span else None,
                per_busy_hour=round(len(jobs) * 3600000 / busy, 3) if busy else None,
                max_concurrency=peak, fourth_slots=fourth, memory_reserve_risks=sum(j['risk'] is True for j in jobs),
                memory_observations=sum(j['risk'] is not None for j in jobs),
                completed=len(jobs), span_ms=span)


def baseline(jobs, field, fallback):
    # Use starts with no other heavy command to avoid counting the same memory twice.
    values = [a[field] for j in jobs if isinstance(a := j['row'].get('admission'), dict)
              and a.get('active') == 0 and number(a.get(field))]
    return median(values) if values else fallback


def replay(jobs, profiles, schedule, allowed, machine, ramp, capacity, memory, idle, stress=False):
    """Use the live decision, not a second approximation of admission or a CPU mask."""
    active, completed, pending = [], [], []
    clock = jobs[0]['arrival'] if jobs else 0
    width = len(allowed)
    cpu_pool = max(1, idle)
    reserve = schedule['RESERVE_MIB'] / 1024

    def available():
        if memory is not None:
            return memory - sum(job['anon_mib'] for job in active) / 1024

    def advance(until=None):
        nonlocal clock
        # The kernel shares one pool. Never invent a speedup or give each job the
        # entire machine when their aggregate recorded demand exceeds the pool.
        demand = sum(job['demand'] for job in active)
        rate = cpu_pool / demand if demand > cpu_pool else 1
        finish = [clock + math.ceil(job['remaining'] / rate) for job in active]
        at = min(finish, default=math.inf)
        if until is not None:
            at = min(at, until)
        if pending:
            at = min(at, pending[0][0])
        for job in active:
            ready = job['begin'] + ramp * 1000
            if ready > clock:
                at = min(at, ready)
        if at == math.inf:
            return False
        for job, end in zip(active, finish):
            job['remaining'] -= (at - clock) * rate
            if end == at:
                if job['measured'] is not None:
                    # Relearn in the simulated CPU context, but never train on
                    # imputed memory, or on a job before its real completion.
                    row = dict(job['row'], cpu_count=width, max_rss_mib=None, peak_anon_mib=job['anon_mib'])
                    heapq.heappush(pending, (max(at, job['end']), job['pid'], row))
                job['end'] = at
                completed.append(job)
        clock = at
        active[:] = [job for job, end in zip(active, finish) if end > at]
        while pending and pending[0][0] <= clock:
            profiles.add(heapq.heappop(pending)[2])
        return True

    for item in jobs:
        while clock < item['arrival']:
            advance(item['arrival'])
        while True:
            if len(active) < capacity:
                sample = available(), None, 0, allowed, machine
                key, reason, estimate = schedule['decide'](active, item, sample, clock / 1000, ramp, profiles)
                if not key:
                    break
            if not advance():
                # No release or future observation can unblock the first ticket.
                # Report the stalled FIFO rather than spinning or forcing a start.
                return completed, reason
        peak = item['measured']
        if peak is None:
            peak = estimate['peak_mib']
        elif stress:
            previous = item['row'].get('cpu_count')
            if number(previous) and previous < width:
                peak = math.ceil(peak * 1.5)
        active.append(dict(item, started=clock / 1000, begin=clock, remaining=item['row']['run_ms'],
                           cpus=allowed, estimate=estimate, anon_mib=peak, risk=False if item['measured'] is not None else None))
        if available() < reserve:
            for job in active:
                if job['risk'] is not None:
                    job['risk'] = True
    while active:
        advance()
    return completed, None


def simulate(rows, history, schedule, allowed, machine, ramp):
    arrivals = sorted(workload(rows, schedule['RESERVE_MIB'] / 1024), key=lambda job: job['arrival'])
    jobs = [job for job in arrivals if job['row']['run_ms'] > 0]
    memory = baseline(jobs, 'available_gib', None)
    idle = min(len(allowed), baseline(jobs, 'idle_cpus', len(allowed)))
    report = dict(model=True, baseline_gib=memory, baseline_idle=idle,
                  counts=dict(heavy=len(arrivals), ran=len(jobs),
                              failed=sum(j['row'].get('exit_code', 0) != 0 for j in arrivals),
                              cancelled=sum('cancel' in j['row'] for j in arrivals),
                              missing_peak=sum(j['measured'] is None for j in jobs)),
                  visible_cpus=len(allowed), actual=metrics(jobs, history['p95']))
    slots = schedule['HEAVY_SLOTS']
    for name, capacity in (('fixed', slots), ('capped', 3), ('adaptive', slots + 1), ('stress', slots + 1)):
        runs, blocked = replay(jobs, history['Profiles'](), schedule, allowed, machine, ramp, capacity,
                               memory, idle, stress=name == 'stress')
        report[name] = dict(metrics(runs, history['p95']), unstarted=len(jobs) - len(runs), blocked=blocked,
                            underestimated=sum(j['measured'] is not None and j['anon_mib'] > j['estimate']['peak_mib']
                                               for j in runs))
    report['limitations'] = [
        'Model, not a benchmark. FIFO positive runtimes, median solo-start resources, zero PSI, no priority.',
        'One shared CPU pool, proportional slowdown above capacity, no assumed speedup.',
        'Recorded peaks held for the run at the inherited CPU width. Missing peaks reserve estimates but never train.',
        'Fixed and capped limit total slots to four and three. Adaptive allows four heavy plus one small job.',
        'Stress adds 50% to peaks recorded with fewer CPUs visible; this is a sensitivity test, not a forecast.',
        'Only completed observations train. A failed run raises the floor but cannot lower it or qualify a profile.',
    ]
    return report
