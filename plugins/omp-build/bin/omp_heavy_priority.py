"""Local, cooperative priority policy for the heavy queue."""

import json
import math
import os
import re
import secrets
import stat
import time
from pathlib import Path


STATE = 'omp-heavy.priority.json'
PREFIX = 'omp-heavy.ticket.'
TICKET = re.compile(r'[0-9]{20}\.[1-9][0-9]*\Z')
# OMP sets one of these for what its agents run: shell, Python kernel, own process.
OMP = ('OMPCODE', 'PI_SESSION_FILE', 'PI_TERMINAL_OWNER_PID')


def operator():
    return not any(os.environ.get(key) for key in OMP)


def control_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('not a regular file')
        data = os.read(fd, 4097)
    finally:
        os.close(fd)
    if len(data) > 4096:
        raise ValueError('control file too long')
    text = os.fsdecode(data).removesuffix('\n')
    if not text or any(char in text for char in ('\n', '\r', '\0')):
        raise ValueError('invalid control file')
    return text


def valid_head(path):
    # Git's validate_headref recognizes a symbolic ref (including the old
    # symlink form) or a detached object ID, not merely a file named HEAD.
    try:
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            return os.readlink(path).startswith('refs/')
        if not stat.S_ISREG(mode):
            return False
        with path.open('rb', buffering=0) as source:
            prefix = source.read(255)
        # Git's whitespace table excludes vertical tab and form feed.
        return re.match(rb'(?:ref:[ \t\r\n]*refs/|[0-9a-fA-F]{40})', prefix) is not None
    except OSError:
        return False


def common_identity(gitdir):
    if not valid_head(gitdir / 'HEAD'):
        return None
    try:
        relative = control_file(gitdir / 'commondir')
    except FileNotFoundError:
        common = gitdir
    else:
        common = gitdir / relative
    if not ((common / 'objects').is_dir() and (common / 'refs').is_dir()):
        return None
    info = common.stat()
    if not stat.S_ISDIR(info.st_mode):
        return None
    return f'{info.st_dev}:{info.st_ino}'


def clone_identity(path):
    try:
        root = Path(path).resolve(strict=True)
        if not root.is_dir():
            return None
        device = root.stat().st_dev
        while True:
            dotgit = root / '.git'
            try:
                info = dotgit.stat()
            except FileNotFoundError:
                identity = common_identity(root)
                if identity:
                    return identity
            else:
                if stat.S_ISDIR(info.st_mode):
                    return common_identity(dotgit)
                if stat.S_ISREG(info.st_mode):
                    text = control_file(dotgit)
                    if text.startswith('gitdir: ') and text[8:]:
                        return common_identity(root / text[8:])
                return None
            parent = root.parent
            if parent == root or parent.stat().st_dev != device:
                break
            root = parent
    except (OSError, ValueError):
        pass
    return None


def validate_flags(urgent):
    if urgent and not operator():
        raise ValueError('--priority is only available to an operator shell, not to an OMP session')


def validate_change(args):
    if not operator():
        raise ValueError('priority commands are only available to an operator shell, not to an OMP session')
    if len(args) != 3 or args[0] not in ('repo', 'ticket'):
        raise ValueError('usage: priority repo PATH SECONDS|off; ticket ID on|off')


def job_fields(urgent):
    return {'priority_v': 1, 'clone': clone_identity(Path.cwd()), 'urgent': bool(urgent)}


def blank():
    # `grants` stays, empty: an older process that is still waiting refuses a state without it.
    return {'repos': {}, 'grants': {}, 'tickets': {}}


class Policy:
    def __init__(self, runtime, open_lock):
        self.runtime = Path(runtime)
        self.open_lock = open_lock
        self.now = time.monotonic()
        self.state = self._read()

    def _read(self):
        try:
            fd = self.open_lock(self.runtime / STATE, os.O_RDONLY)
        except FileNotFoundError:
            return blank()
        try:
            with os.fdopen(fd, 'r') as stream:
                state = json.load(stream)
            if not isinstance(state, dict) or any(not isinstance(state.get(k), dict) for k in blank()):
                raise ValueError('invalid state')
            return state
        except (ValueError, UnicodeError) as error:
            raise OSError('invalid priority state') from error

    def _write(self):
        path = self.runtime / STATE
        temp = self.runtime / (STATE + '.' + secrets.token_hex(16))
        fd = self.open_lock(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
        try:
            with os.fdopen(fd, 'w') as stream:
                json.dump(self.state, stream, separators=(',', ':'))
                stream.write('\n')
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)

    def _prune(self, waiting):
        self.state['repos'] = {key: entry for key, entry in self.state['repos'].items()
                               if isinstance(entry, dict)
                               and isinstance(entry.get('until'), (int, float))
                               and math.isfinite(entry['until']) and entry['until'] > self.now}
        self.state['grants'] = {}
        self.state['tickets'] = {key: {'operator': value['operator']}
                                 for key, value in self.state['tickets'].items()
                                 if key in waiting and isinstance(value, dict) and 'operator' in value}

    def label(self, name, job):
        if not isinstance(job, dict) or job.get('priority_v') != 1:
            return 'normal'
        entry = self.state['tickets'].get(name, {})
        if entry.get('operator', job.get('urgent') is True):
            return 'operator'
        clone = job.get('clone')
        repo = self.state['repos'].get(clone) if isinstance(clone, str) else None
        if isinstance(repo, dict) and isinstance(repo.get('until'), (int, float)) and repo['until'] > self.now:
            return 'repo'
        return 'normal'

    def summary(self):
        for clone, repo in sorted(self.state['repos'].items()):
            if isinstance(repo, dict) and isinstance(repo.get('until'), (int, float)) and repo['until'] > self.now:
                label = ''.join(c if c.isprintable() else '?' for c in repo.get('path', clone))
                remaining = math.ceil(repo['until'] - self.now)
                yield f'priority repo {label} {remaining}s remaining'

    def change(self, args, waiting):
        action, target, value = args
        self._prune(waiting)
        if action == 'repo':
            clone = clone_identity(target)
            if not clone:
                raise ValueError('path is not a Git repository')
            if value == 'off':
                self.state['repos'].pop(clone, None)
            else:
                try:
                    seconds = float(value)
                except ValueError:
                    raise ValueError('duration must be positive and finite') from None
                if not math.isfinite(seconds) or seconds <= 0 or not math.isfinite(self.now + seconds):
                    raise ValueError('duration must be positive and finite')
                self.state['repos'][clone] = {'until': self.now + seconds, 'path': target}
            result = f'priority repo {value}'
        else:
            if value not in ('on', 'off') or not TICKET.fullmatch(target):
                raise ValueError('expected an exact ticket ID and on|off')
            name = PREFIX + target
            job = waiting.get(name)
            if not isinstance(job, dict):
                raise ValueError('waiting ticket not found')
            if job.get('priority_v') != 1:
                raise ValueError('waiting ticket does not support priority')
            self.state['tickets'][name] = {'operator': value == 'on'}
            result = f'priority ticket {target} {value}'
        self._write()
        return result
