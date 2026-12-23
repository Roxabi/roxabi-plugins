import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

const history = resolve(import.meta.dirname, 'omp_heavy_history.py')
const queue = resolve(import.meta.dirname, 'omp_heavy_queue.py')

function run(body: string): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-history-'))
  const code = [
    'import json, os, sys',
    'from pathlib import Path',
    'from runpy import run_path',
    'history = run_path(sys.argv[1])',
    'queue = run_path(sys.argv[2])',
    'root = Path(sys.argv[3])',
    'open_lock = queue["open_lock"]',
    body,
  ].join('\n')
  try {
    const result = spawnSync('python3', ['-I', '-c', code, history, queue, root], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    return JSON.parse(result.stdout)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it.skipIf(process.platform !== 'linux')('reads archive then current and skips a missing or corrupt journal', () => {
  const got = run(`
listed = list(history['records'](root, open_lock))
created = os.listdir(root)
nl = chr(10)
(root / 'omp-heavy.jsonl').write_text('{"n": 9}' + nl)
lines = ['{bad}', '{"n":1}', '', '[]', '"x"', '{"n":2}', '{"n":3}' + ('x' * 20000)]
(root / 'omp-heavy.timings.jsonl.1').write_bytes((nl.join(lines) + nl).encode())
(root / 'omp-heavy.timings.jsonl').write_text('{"n":4}' + nl)
for path in (root / 'omp-heavy.timings.jsonl.1', root / 'omp-heavy.timings.jsonl'):
    os.chmod(path, 0o600)
rows = list(history['records'](root, open_lock))
print(json.dumps({'listed': listed, 'rows': rows, 'created': created}))
`)
  expect(got.listed).toEqual([])
  expect(got.created).toEqual([])
  expect(got.rows).toEqual([{ n: 1 }, { n: 2 }, { n: 4 }])
})

it.skipIf(process.platform !== 'linux')('skips a symlink, hard link, or group-readable journal', () => {
  const got = run(`
def write(path, text, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    os.write(fd, text)
    os.fchmod(fd, mode)
    os.close(fd)
real = root / 'real.jsonl'
nl = chr(10).encode()
write(real, b'{"n":1}' + nl, 0o600)
link = root / 'omp-heavy.timings.jsonl'
os.symlink(real, link)
linked = list(history['records'](root, open_lock))
link.unlink()
write(link, b'{"n":2}' + nl, 0o600)
os.link(link, root / 'extra')
shared = list(history['records'](root, open_lock))
(root / 'extra').unlink()
private = list(history['records'](root, open_lock))
os.chmod(link, 0o644)
opened = list(history['records'](root, open_lock))
os.mkdir(root / 'omp-heavy.timings.jsonl.1')
os.chmod(link, 0o600)
beside = list(history['records'](root, open_lock))
print(json.dumps({'linked': linked, 'shared': shared, 'private': private, 'opened': opened, 'beside': beside}))
`)
  expect(got.linked).toEqual([])
  expect(got.shared).toEqual([])
  expect(got.private).toEqual([{ n: 2 }])
  expect(got.opened).toEqual([])
  expect(got.beside).toEqual([{ n: 2 }])
})

it.skipIf(process.platform !== 'linux')('keeps only complete lines from the tail of an oversize journal', () => {
  const got = run(`
path = root / 'omp-heavy.timings.jsonl'
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
nl = chr(10).encode()
os.write(fd, b'x' * history['LOG_MAX_BYTES'])
os.write(fd, nl + b'{"n":1}' + nl + b'{"n":2}' + nl + b'{"cut"')
os.close(fd)
print(json.dumps(list(history['records'](root, open_lock))))
`)
  expect(got).toEqual([{ n: 1 }, { n: 2 }])
})

// Each scenario starts with empty profiles. Rows default to a complete, successful run.
const profiles = `
job = {'clone': '1:1', 'repo': 'demo:review', 'command': 'bun test'}
def row(peak, width=4, **extra):
    return dict(dict(kind='heavy', exit_code=0, clone='1:1', repo='demo:main', command='bun test', cpu_count=width,
                     peak_anon_mib=peak, run_ms=5000, ended_at=1), **extra)
def load(rows):
    profiles = history['Profiles']()
    for item in rows:
        profiles.add(item)
    return profiles
`

it.skipIf(process.platform !== 'linux')('learns one peak per command across worktrees once five runs exist', () => {
  const got = run(`${profiles}
seen = history['Profiles']()
steps = [seen.estimate(job, 4)]
for index in range(5):
    seen.add(row(2048, repo='demo:wt-%d' % index))
    steps.append(seen.estimate(job, 4))
print(json.dumps({'steps': steps, 'namesake': seen.estimate(dict(job, clone='1:2'), 4),
                  'successor': seen.estimate(dict(job, repo='other'), 4),
                  'task': seen.estimate(dict(job, command='bun lint'), 4),
                  'untrained': [history['untrained'](width) for width in (1, 5, 6, 8, 13, 14, 24)]}))
`)
  // Each complete run removes one fifth of the gap between the default and the observed peak.
  expect(got.steps).toEqual([
    { peak_mib: 4096, source: 'default', samples: 0 },
    { peak_mib: 3687, source: 'default', samples: 1 },
    { peak_mib: 3277, source: 'default', samples: 2 },
    { peak_mib: 2868, source: 'default', samples: 3 },
    { peak_mib: 2458, source: 'default', samples: 4 },
    { peak_mib: 2048, source: 'history', samples: 5 },
  ])
  // Another clone with the same directory name, then another name on a reused inode.
  expect(got.namesake).toEqual({ peak_mib: 4096, source: 'default', samples: 0 })
  expect(got.successor).toEqual({ peak_mib: 4096, source: 'default', samples: 0 })
  expect(got.task).toEqual({ peak_mib: 4096, source: 'default', samples: 0 })
  expect(got.untrained).toEqual([4096, 4096, 4608, 6144, 9984, 10240, 10240])
})

it.skipIf(process.platform !== 'linux')('never trains on partial, short, light or malformed runs', () => {
  const got = run(`${profiles}
partial = dict(
    failed=dict(exit_code=1), cancelled=dict(cancel=dict(phase='running', reason='exec_timeout')),
    short=dict(run_ms=999), zero=dict(run_ms=0), light=dict(kind='light'), boolean=dict(exit_code=False),
    no_peak=dict(peak_anon_mib=None), no_end=dict(ended_at=None), no_width=dict(cpu_count=None),
    no_clone=dict(clone=None), orphan=dict(repo=':orphan'), unnamed=dict(command=''),
)
print(json.dumps({name: load([row(9, **extra)] * 8).estimate(job, 4) for name, extra in partial.items()}))
`)
  expect(Object.keys(got)).toHaveLength(12)
  for (const [name, estimate] of Object.entries(got)) {
    expect(estimate, name).toEqual({ peak_mib: 4096, source: 'default', samples: 0 })
  }
})

it.skipIf(process.platform !== 'linux')('raises the forecast on a failed peak at once and lowers it gradually', () => {
  const got = run(`${profiles}
seen = load([row(9)] * 16)
peaks = [seen.estimate(job, 4)['peak_mib']]
def add(peak, count=1, **extra):
    for _ in range(count):
        seen.add(row(peak, **extra))
    peaks.append(seen.estimate(job, 4)['peak_mib'])
add(5132, repo='demo:hotfix', exit_code=1)
add(12, exit_code=1)
add(9)
add(9, history['WINDOW'])
learning = load([row(9), row(7000, exit_code=1)])
print(json.dumps({'peaks': peaks, 'learning': learning.estimate(job, 4)}))
`)
  // The floor closes one eighth of the gap per complete run. A small failure proves nothing.
  expect(got.peaks).toEqual([9, 5132, 5132, 4491, 9])
  expect(got.learning).toEqual({ peak_mib: 7000, source: 'default', samples: 1 })
})

it.skipIf(process.platform !== 'linux')(
  'compares only runs and running copies that saw the same number of CPUs',
  () => {
    const got = run(`${profiles}
small = load([row(9)] * 5)
large = load([row(9000)] * 5 + [row(9500, exit_code=1)])
copy = dict(job, cpus=[0, 1, 2, 3], anon_mib=700, peak_anon_mib=800)
print(json.dumps({'same': small.estimate(job, 4), 'wider': small.estimate(job, 8), 'large': large.estimate(job, 8),
                  'copy': small.estimate(job, 4, [copy]), 'other_copy': large.estimate(job, 8, [dict(copy, anon_mib=9000)])}))
`)
    expect(got).toEqual({
      same: { peak_mib: 9, source: 'history', samples: 5 },
      wider: { peak_mib: 6144, source: 'default', samples: 0 },
      large: { peak_mib: 6144, source: 'default', samples: 0 },
      copy: { peak_mib: 800, source: 'history', samples: 5 },
      other_copy: { peak_mib: 6144, source: 'default', samples: 0 },
    })
  },
)

it.skipIf(process.platform !== 'linux')('uses the 95th percentile of the window and drops the coldest command', () => {
  const got = run(`${profiles}
window, limit = history['WINDOW'], history['MAX_KEYS']
kept = load(row(1000 + window - index) for index in range(window + 1)).estimate(job, 4)
many = load(row(2048, repo='r%d' % index) for index in range(limit + 1))
print(json.dumps({'window': window, 'kept': kept,
                  'oldest': many.estimate(dict(job, repo='r0'), 4)['samples'],
                  'newest': many.estimate(dict(job, repo='r%d' % limit), 4)['samples']}))
`)
  // The window holds 1000 to 1063 MiB; the first run, at 1064 MiB, has left it.
  expect(got.kept).toEqual({ peak_mib: 1060, source: 'history', samples: got.window })
  expect(got.oldest).toBe(0)
  expect(got.newest).toBe(1)
})

it.skipIf(process.platform !== 'linux')(
  'shows a waiter each new record once across a partial line and a rotation',
  () => {
    const got = run(`${profiles}
log = root / 'omp-heavy.timings.jsonl'
def append(text):
    fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    os.write(fd, text.encode())
    os.close(fd)
for _ in range(5):
    append(json.dumps(row(9)) + chr(10))
journal = history['Journal'](root, open_lock)
look = lambda: journal.refresh().estimate(job, 4)
seen = [look()]
append(json.dumps(row(5132, exit_code=1)))
seen.append(look())
append(chr(10))
log.rename(root / 'omp-heavy.timings.jsonl.1')
append(json.dumps(row(9)) + chr(10))
seen += [look(), look()]
print(json.dumps({'seen': seen}))
`)
    expect(got.seen).toEqual([
      { peak_mib: 9, source: 'history', samples: 5 },
      { peak_mib: 9, source: 'history', samples: 5 },
      { peak_mib: 4491, source: 'history', samples: 6 },
      { peak_mib: 4491, source: 'history', samples: 6 },
    ])
  },
)

it.skipIf(process.platform !== 'linux')('keeps every record in order when the journal rotates during a read', () => {
  const got = run(`
log = root / 'omp-heavy.timings.jsonl'
def write(*numbers):
    fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    for number in numbers:
        os.write(fd, (json.dumps({'n': number}) + chr(10)).encode())
    os.close(fd)
def rotating(at):
    calls = []
    def opened(path, *args, **options):
        if len(calls) == at:
            log.rename(root / 'omp-heavy.timings.jsonl.1')
            write(at * 10 + 13)
        calls.append(path)
        return open_lock(path, *args, **options)
    return opened
write(1, 2)
offsets = {}
read = lambda opener: [row['n'] for row in history['records'](root, opener, offsets)]
seen = [read(open_lock)]
for at in (1, 0):
    write(at * 10 + 11, at * 10 + 12)
    seen += [read(rotating(at)), read(open_lock)]
print(json.dumps({'seen': seen}))
`)
  // Rotation between the two opens, then before the first one. No record is lost or replayed.
  expect(got.seen).toEqual([[1, 2], [21, 22], [23], [11, 12, 13], []])
})

it.skipIf(process.platform !== 'linux')('learns the peak of the largest process when samples missed it', () => {
  const got = run(`${profiles}
print(json.dumps(load([row(9, max_rss_mib=900)] * 5).estimate(job, 4)))
`)
  expect(got).toEqual({ peak_mib: 900, source: 'history', samples: 5 })
})
