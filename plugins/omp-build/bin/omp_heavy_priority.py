"""Local, cooperative priority policy for the heavy queue."""

import hashlib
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
HANDLE = re.compile(r'h1\.([1-9][0-9]*)\.([0-9]+)\.([0-9a-f]{32})\Z')
OWN = ('PI_TERMINAL_OWNER_PID', 'PI_SESSION_ID', 'OMP_REVIEW_DISPATCH_INSTANCE')
LAUNCHER = ('OMP_REVIEW_COORDINATOR', 'OMP_REVIEW_COORDINATOR_SESSION',
            'OMP_REVIEW_COORDINATOR_INSTANCE')


def process_start(pid):
    try:
        text = Path(f'/proc/{pid}/stat').read_text()
        fields = text[text.rfind(')') + 2:].split()
        if fields[0] == 'Z':
            return None
        return fields[19]
    except (OSError, IndexError):
        return None


def identity(values):
    pid, session, instance = values
    if not pid or not pid.isascii() or not pid.isdecimal() or int(pid) <= 0 or not session or not instance:
        return None
    pid = str(int(pid))
    start = process_start(pid)
    if start is None:
        return None
    data = json.dumps([pid, start, session, instance], separators=(',', ':')).encode()
    digest = hashlib.sha256(data).hexdigest()[:32]
    return f'h1.{pid}.{start}.{digest}'


def live(handle):
    match = HANDLE.fullmatch(handle) if isinstance(handle, str) else None
    return bool(match and process_start(match[1]) == match[2])


def caller():
    own = [os.environ.get(key, '') for key in OWN]
    related = [os.environ.get(key, '') for key in LAUNCHER]
    if not any(own + related):
        return 'operator', None
    handle = identity(own)
    if not handle:
        return 'invalid', None
    return 'agent', handle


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


def common_directory(gitdir):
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
    return common


def clone_directory(path):
    """Return the Git common directory of path, the same for all worktrees of a clone, or None."""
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
                common = common_directory(root)
                if common:
                    return common
            else:
                if stat.S_ISDIR(info.st_mode):
                    return common_directory(dotgit)
                if stat.S_ISREG(info.st_mode):
                    text = control_file(dotgit)
                    if text.startswith('gitdir: ') and text[8:]:
                        return common_directory(root / text[8:])
                return None
            parent = root.parent
            if parent == root or parent.stat().st_dev != device:
                break
            root = parent
    except (OSError, ValueError):
        pass
    return None


def clone_identity(path):
    info = common.stat() if (common := clone_directory(path)) else None
    return info and f'{info.st_dev}:{info.st_ino}'


def validate_flags(urgent):
    if urgent and caller()[0] != 'operator':
        raise ValueError('--priority is only available to an operator')


def job_fields(urgent):
    return {'priority_v': 1, 'clone': clone_identity(Path.cwd()),
            'launcher': identity([os.environ.get(key, '') for key in LAUNCHER]),
            'urgent': bool(urgent)}


def blank():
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
        self.state['grants'] = {key: value for key, value in self.state['grants'].items()
                                if value is True and live(key)}
        self.state['tickets'] = {key: value for key, value in self.state['tickets'].items()
                                 if key in waiting and isinstance(value, dict)}
        for entry in self.state['tickets'].values():
            owner = entry.get('delegate')
            if owner and owner not in self.state['grants']:
                entry.pop('delegate', None)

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
        owner = entry.get('delegate')
        if (owner and owner == job.get('launcher') and live(owner)
                and self.state['grants'].get(owner) is True):
            return 'delegated'
        return 'normal'

    def summary(self):
        for clone, repo in sorted(self.state['repos'].items()):
            if isinstance(repo, dict) and isinstance(repo.get('until'), (int, float)) and repo['until'] > self.now:
                label = ''.join(c if c.isprintable() else '?' for c in repo.get('path', clone))
                remaining = math.ceil(repo['until'] - self.now)
                yield f'priority repo {label} {remaining}s remaining'
        for handle in sorted(self.state['grants']):
            if live(handle):
                yield f'priority delegate {handle}'

    def change(self, args, waiting):
        kind, handle = caller()
        if args == ['whoami']:
            if kind != 'agent':
                raise ValueError('whoami requires a live OMP identity')
            return handle
        if kind == 'invalid':
            raise ValueError('incomplete or unavailable OMP identity')
        if not args or args[0] not in ('repo', 'ticket', 'delegate') or len(args) != 3:
            raise ValueError('usage: priority repo PATH SECONDS|off; ticket ID on|off; delegate HANDLE on|off')
        action, target, value = args
        if action != 'ticket' and kind != 'operator':
            raise ValueError('operator only')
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
        elif action == 'delegate':
            if value not in ('on', 'off') or not HANDLE.fullmatch(target):
                raise ValueError('expected a valid handle and on|off')
            if value == 'on':
                if not live(target):
                    raise ValueError('delegate is not live')
                self.state['grants'][target] = True
            else:
                self.state['grants'].pop(target, None)
                for entry in self.state['tickets'].values():
                    if entry.get('delegate') == target:
                        entry.pop('delegate', None)
            result = f'priority delegate {value}'
        else:
            if value not in ('on', 'off') or not TICKET.fullmatch(target):
                raise ValueError('expected an exact ticket ID and on|off')
            name = PREFIX + target
            job = waiting.get(name)
            if kind == 'agent' and (not self.state['grants'].get(handle)
                                    or not isinstance(job, dict)
                                    or job.get('priority_v') != 1
                                    or job.get('launcher') != handle):
                raise ValueError('not authorized for this ticket')
            if not isinstance(job, dict):
                raise ValueError('waiting ticket not found')
            if job.get('priority_v') != 1:
                raise ValueError('waiting ticket does not support priority')
            entry = self.state['tickets'].setdefault(name, {})
            if kind == 'operator':
                entry['operator'] = value == 'on'
            elif value == 'on':
                entry['delegate'] = handle
            else:
                entry.pop('delegate', None)
            result = f'priority ticket {target} {value}'
        self._write()
        return result
