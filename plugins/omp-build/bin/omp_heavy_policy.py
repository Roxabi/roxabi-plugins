"""Parse deadlines and classify direct Git pushes conservatively."""

import math
import os
import stat
import subprocess
import time
from pathlib import Path
from runpy import run_path

ordering = run_path(str(Path(__file__).resolve().with_name('omp_heavy_queue.py')))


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


def observe(runtime, command, slots):
    locked = command['lock_snapshot']()

    def read(names):
        return live_jobs(runtime, names, locked, ordering['open_lock'], ordering['metadata'])

    return read(slots), read(ordering['ticket_names'](runtime))


def prediction(job):
    estimate = job.get('estimate')
    if not estimate:
        return ''
    return f" peak={estimate['peak_mib']}MiB source={estimate['source']} samples={estimate['samples']}"


def status(runtime, command, usage, resources, decide, ramp, slots):
    def snapshot():
        active, jobs = observe(runtime, command, slots)
        rules = ordering['rules_for'](runtime)
        fairness = ordering['read_fairness'](runtime)
        names = ordering['order'](jobs, rules, active.values(), fairness)
        return active, [(name, jobs[name]) for name in names], rules

    usage['window']()
    active, waiting, rules = snapshot()
    now = time.monotonic()
    try:
        sample = resources(waiting[0][1]['pid']) if waiting else resources()
    except (KeyError, ProcessLookupError, PermissionError):
        sample = resources()
        reason = 'CPU: first waiter affinity unavailable'
    else:
        if (active, waiting) != snapshot()[:2] or (waiting and any('started' not in job for job in active.values())):
            reason = 'preview unavailable: queue changed or slot not published'
        else:
            candidate = waiting[0][1] if waiting else {'repo': '', 'command': ''}
            _, reason, estimate = decide(list(active.values()), candidate, sample, now, ramp)
            reason = (reason or 'ready') + prediction({'estimate': estimate})
    ram, idle, memory, _, machine = sample

    def value(number):
        return '?' if number is None else f'{number:.1f}'

    print(f'RAM {value(ram)} GiB available | CPU {machine} logical, {value(idle)} idle | memory pressure {value(memory)}%')
    print(f'{len(active)} running, {len(waiting)} waiting | next: {reason}')
    for job in active.values():
        count = len(job['cpus']) if job.get('cpus') else '?'
        detail = f'visible_cpus={count}' + prediction(job)
        if 'anon_mib' in job:
            detail += f" current={job['anon_mib']}MiB observed_peak={job.get('peak_anon_mib', '?')}MiB"
        show_job('RUN', job, now, 'started', detail)
    for position, (name, job) in enumerate(waiting, 1):
        ticket = name.removeprefix(ordering['TICKET_PREFIX'])
        detail = f"ticket={ticket} priority={job['priority']}"
        tail = reason if position == 1 else ('fairness' if job.get('fairness_deferred') else 'FIFO')
        show_job(f'WAIT #{position}', job, now, 'queued', f'{detail} {tail}')
    for line in rules.summary():
        print(line)


def parse(args):
    timeouts = {'--exec-timeout': None, '--wait-timeout': None}
    urgent = False
    explicit = False
    while args and args[0].startswith('-'):
        flag = args.pop(0)
        if flag == '--':
            explicit = True
            break
        if flag == '--priority' and not urgent:
            urgent = True
            continue
        if flag not in timeouts or not args:
            raise ValueError()
        value = float(args.pop(0))
        if not math.isfinite(value) or value <= 0 or value > 86400 * 365:
            raise ValueError()
        timeouts[flag] = value
    if not args:
        raise ValueError()
    # `status` has always been a passive query even after `--`. Only the new
    # administration command needs escaping to preserve existing executables.
    control = None
    if args == ['status']:
        control = 'status'
    elif args == ['simulate'] and not explicit:
        control = 'simulate'
    elif args[0] == 'priority' and not explicit:
        control = 'priority'
    elif args[0] == 'classify' and len(args) > 1 and not explicit:
        control = 'classify'
    if control and (urgent or any(timeouts.values())):
        raise ValueError()
    timeouts['control'] = control
    timeouts['--priority'] = urgent
    return timeouts


SAFE_PUSH_FLAGS = frozenset((
    '-u', '--set-upstream', '--force-with-lease', '--force-if-includes', '--no-force-if-includes',
    '--tags', '--follow-tags', '--delete', '-d', '--dry-run', '-n', '--atomic', '--no-atomic',
    '--porcelain', '--quiet', '-q', '--verbose', '-v', '--progress', '--no-progress', '--all',
    '--prune', '--mirror', '--ipv4', '-4', '--ipv6', '-6', '--no-signed', '--signed=false',
    '--no-recurse-submodules', '--recurse-submodules=no', '--verify',
))


SAFE_GIT_ENV = frozenset((
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
    'GIT_COMMITTER_DATE', 'GIT_TERMINAL_PROMPT', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_ASKPASS',
))


def light_push(git_exe, repository, tail):
    if any(key.startswith('GIT_') and key not in SAFE_GIT_ENV for key in os.environ):
        return False
    for arg in tail[1:]:
        if arg == '--':
            break
        if arg.startswith('-') and arg not in SAFE_PUSH_FLAGS and not arg.startswith('--force-with-lease='):
            return False
    try:
        top = subprocess.run([git_exe, 'rev-parse', '--show-toplevel'], capture_output=True, timeout=2, check=True)
        toplevel = os.fsdecode(top.stdout).removesuffix('\n')
        if not toplevel or '\n' in toplevel or (Path(toplevel) / '.gitmodules').exists():
            return False
        # Classifying must neither run the repository's fsmonitor program nor fetch the objects of a partial clone.
        passive = {**os.environ, 'GIT_NO_LAZY_FETCH': '1'}
        index = subprocess.run([git_exe, '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', '.gitmodules'],
                               cwd=toplevel, env=passive, capture_output=True, timeout=2)
        if index.returncode != 0 or index.stdout:
            return False
        head = subprocess.run([git_exe, 'rev-parse', '--verify', '-q', 'HEAD'],
                              cwd=toplevel, capture_output=True, timeout=2)
        if head.returncode not in (0, 1):
            return False
        if head.returncode == 0:
            tree = subprocess.run([git_exe, 'ls-tree', '-z', '--name-only', 'HEAD', '--', '.gitmodules'],
                                  cwd=toplevel, env=passive, capture_output=True, timeout=2)
            if tree.returncode != 0 or tree.stdout:
                return False
        setting = subprocess.run([git_exe, 'config', '--get', 'push.recurseSubmodules'], capture_output=True, timeout=2)
        if setting.returncode != 1 and not (setting.returncode == 0 and setting.stdout.strip().lower() in (b'no', b'false', b'0')):
            return False
        setting = subprocess.run([git_exe, 'config', '--type=bool', '--get', 'submodule.recurse'],
                                 capture_output=True, timeout=2)
        if setting.returncode != 1 and not (setting.returncode == 0 and setting.stdout.strip().lower() == b'false'):
            return False
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    base_repo = None
    try:
        dirs = subprocess.run([git_exe, 'rev-parse', '--git-dir', '--git-common-dir'],
                              capture_output=True, timeout=2, check=True)
        lines = os.fsdecode(dirs.stdout).splitlines()
        if len(lines) == 2 and lines[0] and lines[1]:
            git_dir = (Path.cwd() / lines[0]).resolve()
            common_path = (Path.cwd() / lines[1]).resolve()
            dot_git = Path(toplevel) / '.git'
            if common_path.name == '.git' and not dot_git.is_symlink():
                if dot_git.is_dir() and dot_git.resolve() == common_path:
                    base_repo = common_path.parent.name
                elif dot_git.is_file() and git_dir.parent == common_path / 'worktrees':
                    backlink = git_dir / 'gitdir'
                    if backlink.is_file():
                        target = os.fsdecode(backlink.read_bytes()).strip()
                        if target and (git_dir / target).resolve() == dot_git.resolve():
                            base_repo = common_path.parent.name
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    if not base_repo:
        return False
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    try:
        fd = os.open(config / 'omp-heavy' / 'light-push-repos', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022:
                chunks, total = [], 0
                while total < 65537:
                    chunk = os.read(fd, 65537 - total)
                    if not chunk:
                        break
                    chunks.append(chunk)
                    total += len(chunk)
                if total <= 65536:
                    names = {name for line in b''.join(chunks).decode('utf-8').splitlines()
                             if (name := line.partition('#')[0].strip())}
                    if base_repo in names:
                        return True
        finally:
            os.close(fd)
    except (OSError, UnicodeError):
        pass
    try:
        hooks = subprocess.run([git_exe, 'hook', 'list', 'pre-push'], capture_output=True, timeout=2)
        if hooks.returncode not in (1, 129):
            return False
        result = subprocess.run([git_exe, 'rev-parse', '--git-path', 'hooks/pre-push'],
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
