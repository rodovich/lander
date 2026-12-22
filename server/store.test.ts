import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rename,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  readTasks,
  readTask,
  retainedProjection,
  writeTask,
  mutateTask,
  queueMutation,
  discardPendingMutations,
  observeWrites,
  withMutationLock,
  drainMutationLocks,
} from './store'

type Rec = {
  id: string
  createdAt: string
  updatedAt?: string
  title?: string
  n?: number
}

let dir: string
const file = (id: string) => path.join(dir, `${id}.json`)
const rec = (over: Partial<Rec> & { id: string }): Rec => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'lander-store-'))
})
afterEach(async () => {
  await drainMutationLocks()
  await rm(dir, { recursive: true, force: true })
})

describe('readTasks', () => {
  it('returns [] when the dir does not exist', async () => {
    expect(await readTasks(path.join(dir, 'nope'))).toEqual([])
  })

  it('returns [] for an empty dir', async () => {
    expect(await readTasks(dir)).toEqual([])
  })

  it('skips non-.json entries, including mid-write .tmp files', async () => {
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a' })))
    await writeFile(path.join(dir, 'a.json.deadbeef.tmp'), '{ partial')
    await writeFile(path.join(dir, 'notes.txt'), 'hello')
    await mkdir(path.join(dir, 'subdir'))
    const tasks = await readTasks<Rec>(dir)
    expect(tasks.map((t) => t.id)).toEqual(['a'])
  })

  it('skips unreadable/invalid-JSON files without aborting the listing', async () => {
    await writeFile(file('good'), JSON.stringify(rec({ id: 'good' })))
    await writeFile(file('bad'), 'not json {')
    const tasks = await readTasks<Rec>(dir)
    expect(tasks.map((t) => t.id)).toEqual(['good'])
  })

  it('sorts by updatedAt descending (newest first)', async () => {
    await writeFile(
      file('old'),
      JSON.stringify(rec({ id: 'old', updatedAt: '2026-01-01T00:00:00.000Z' })),
    )
    await writeFile(
      file('new'),
      JSON.stringify(rec({ id: 'new', updatedAt: '2026-03-01T00:00:00.000Z' })),
    )
    await writeFile(
      file('mid'),
      JSON.stringify(rec({ id: 'mid', updatedAt: '2026-02-01T00:00:00.000Z' })),
    )
    const tasks = await readTasks<Rec>(dir)
    expect(tasks.map((t) => t.id)).toEqual(['new', 'mid', 'old'])
  })

  it('falls back to createdAt when updatedAt is absent', async () => {
    // 'a' has no updatedAt (legacy record) but a newer createdAt; 'b' has an
    // older updatedAt. 'a' must sort first via the createdAt fallback.
    await writeFile(
      file('a'),
      JSON.stringify(rec({ id: 'a', createdAt: '2026-05-01T00:00:00.000Z' })),
    )
    await writeFile(
      file('b'),
      JSON.stringify(
        rec({ id: 'b', updatedAt: '2026-04-01T00:00:00.000Z' }),
      ),
    )
    const tasks = await readTasks<Rec>(dir)
    expect(tasks.map((t) => t.id)).toEqual(['a', 'b'])
  })
})

// A retainedProjection keeps projections between calls and revalidates each
// file's mtime/size, so the 2s list poll stops re-parsing a corpus that hasn't
// changed. These pin the property that makes that safe: the result still
// reflects what is on disk, including writes the server did not make. Every
// write here is out-of-band by construction — the suite writes files directly
// and never goes through the store — so a cache that trusted its own writes
// would fail this whole block.
describe('retainedProjection caching', () => {
  const cached = retainedProjection((record) => record as Rec)
  const readCached = async (d: string) => (await cached(d)).map((e) => e.value)

  it('reflects a changed file rather than the retained parse', async () => {
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'first' })))
    expect((await readCached(dir))[0].title).toBe('first')

    // A longer title, so the record differs in size as well as mtime — two
    // writes inside one filesystem timestamp tick are otherwise possible.
    await writeFile(
      file('a'),
      JSON.stringify(rec({ id: 'a', title: 'second, and rather longer' })),
    )
    expect((await readCached(dir))[0].title).toBe('second, and rather longer')
  })

  it('picks up a file created after an earlier read', async () => {
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a' })))
    expect(await readCached(dir)).toHaveLength(1)

    await writeFile(file('b'), JSON.stringify(rec({ id: 'b' })))
    expect((await readCached(dir)).map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('drops a record whose file has gone, and keeps the rest', async () => {
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a' })))
    await writeFile(file('b'), JSON.stringify(rec({ id: 'b' })))
    expect(await readCached(dir)).toHaveLength(2)

    await rm(file('a'))
    expect((await readCached(dir)).map((t) => t.id)).toEqual(['b'])
  })

  it('keeps pools distinct when a record moves between them', async () => {
    // Archiving renames between tasks/ and archived/, which preserves both mtime
    // and size — so a cache keyed by basename would serve the moved record from
    // whichever pool saw it first.
    const other = path.join(dir, 'archived')
    await mkdir(other, { recursive: true })
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'active' })))
    expect(await readCached(dir)).toHaveLength(1)
    expect(await readCached(other)).toHaveLength(0)

    await rename(file('a'), path.join(other, 'a.json'))
    expect(await readCached(dir)).toHaveLength(0)
    expect((await readCached(other))[0].title).toBe('active')
  })

  it('still skips a file that becomes invalid, and recovers when it is fixed', async () => {
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'ok' })))
    expect(await readCached(dir)).toHaveLength(1)

    await writeFile(file('a'), '{ not json at all')
    expect(await readCached(dir)).toHaveLength(0)

    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'ok again' })))
    expect((await readCached(dir))[0].title).toBe('ok again')
  })
})

describe('retainedProjection', () => {
  it('projects each file once until it changes, in filename order', async () => {
    let calls = 0
    const read = retainedProjection((record, id) => {
      calls++
      return `${id}:${(record as Rec).title}`
    })
    await writeFile(file('b'), JSON.stringify(rec({ id: 'b', title: 'bee' })))
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'ay' })))
    expect((await read(dir)).map((e) => e.value)).toEqual(['a:ay', 'b:bee'])
    expect((await read(dir)).map((e) => e.value)).toEqual(['a:ay', 'b:bee'])
    expect(calls).toBe(2)

    await writeFile(file('a'), JSON.stringify(rec({ id: 'a', title: 'ay, changed' })))
    expect((await read(dir)).map((e) => e.value)).toEqual(['a:ay, changed', 'b:bee'])
    expect(calls).toBe(3)
  })

  it('skips a file the projection throws on, or that is invalid', async () => {
    const read = retainedProjection((record) => {
      if ((record as Rec).title === 'bad') throw new Error('no')
      return (record as Rec).id
    })
    await writeFile(file('a'), JSON.stringify(rec({ id: 'a' })))
    await writeFile(file('b'), JSON.stringify(rec({ id: 'b', title: 'bad' })))
    await writeFile(file('c'), 'not json {')
    expect((await read(dir)).map((e) => e.value)).toEqual(['a'])
  })

  it('when strict, rejects on what it would skip, but not on a missing dir', async () => {
    const read = retainedProjection((record) => record, { strict: true })
    expect(await read(path.join(dir, 'nope'))).toEqual([])
    await writeFile(file('c'), 'not json {')
    await expect(read(dir)).rejects.toThrow()
  })
})

describe('readTask', () => {
  it('returns the parsed record for an existing file', async () => {
    const r = rec({ id: 'x', title: 'hi' })
    await writeFile(file('x'), JSON.stringify(r))
    expect(await readTask<Rec>(dir, 'x')).toEqual(r)
  })

  it('returns null for a missing file', async () => {
    expect(await readTask<Rec>(dir, 'ghost')).toBeNull()
  })

  it('returns null (not throw) for invalid JSON', async () => {
    await writeFile(file('broken'), '{ not json')
    expect(await readTask<Rec>(dir, 'broken')).toBeNull()
  })

  it('rejects a filename/body identity mismatch', async () => {
    await writeFile(file('wanted'), JSON.stringify(rec({ id: 'other' })))
    expect(await readTask<Rec>(dir, 'wanted')).toBeNull()
  })

  it('returns null for an id that differs from the filename only in case', async () => {
    // No body id, so only the filename can tell the two apart.
    await writeFile(file('Mixed'), JSON.stringify({ title: 'hi' }))
    expect(await readTask<Rec>(dir, 'mixed')).toBeNull()
  })
})

describe('writeTask', () => {
  it('writes JSON that round-trips through readTask', async () => {
    const r = rec({ id: 'r', title: 'round', n: 7 })
    await writeTask(file('r'), r)
    expect(await readTask<Rec>(dir, 'r')).toEqual(r)
  })

  it('pretty-prints with two-space indentation', async () => {
    await writeTask(file('p'), rec({ id: 'p' }))
    const raw = await readFile(file('p'), 'utf8')
    expect(raw).toContain('\n  "id": "p"')
  })

  it('leaves no temp file behind (atomic rename)', async () => {
    await writeTask(file('a'), rec({ id: 'a' }))
    const entries = await readdir(dir)
    expect(entries).toEqual(['a.json'])
    expect(entries.some((e) => e.endsWith('.tmp'))).toBe(false)
  })

  it('handles concurrent writes to different files without colliding', async () => {
    await Promise.all([
      writeTask(file('one'), rec({ id: 'one' })),
      writeTask(file('two'), rec({ id: 'two' })),
      writeTask(file('three'), rec({ id: 'three' })),
    ])
    const tasks = await readTasks<Rec>(dir)
    expect(tasks.map((t) => t.id).sort()).toEqual(['one', 'three', 'two'])
    expect((await readdir(dir)).some((e) => e.endsWith('.tmp'))).toBe(false)
  })

  it('notifies observers only after the committed file is readable', async () => {
    let observed: Rec | undefined
    const stop = observeWrites((written, value) => {
      if (written === file('observed')) observed = value as Rec
    })
    try {
      const value = rec({ id: 'observed', title: 'ready' })
      await writeTask(file('observed'), value)
      expect(observed).toEqual(value)
      expect(await readTask<Rec>(dir, 'observed')).toEqual(value)
    } finally {
      stop()
    }
  })
})

describe('mutateTask', () => {
  const mutate = (id: string, fn: (t: Rec) => void) =>
    mutateTask<Rec>(file(id), fn, { key: id })

  it('reads, applies the mutation, and persists it', async () => {
    await writeTask(file('m'), rec({ id: 'm', n: 1 }))
    await mutate('m', (t) => {
      t.n = (t.n ?? 0) + 1
      t.title = 'changed'
    })
    const after = await readTask<Rec>(dir, 'm')
    expect(after).toMatchObject({ n: 2, title: 'changed' })
  })

  it('reads fresh from disk, so it does not clobber an out-of-band edit', async () => {
    await writeTask(file('m'), rec({ id: 'm', title: 'orig', n: 1 }))
    // Simulate an HTTP endpoint editing a different field between writes.
    await writeFile(file('m'), JSON.stringify(rec({ id: 'm', title: 'edited', n: 1 })))
    await mutate('m', (t) => {
      t.n = 99
    })
    const after = await readTask<Rec>(dir, 'm')
    // The mutation lands, and the out-of-band title edit survives.
    expect(after).toMatchObject({ title: 'edited', n: 99 })
  })

  it('serializes overlapping mutations so neither update is lost', async () => {
    await writeTask(file('m'), rec({ id: 'm', n: 0 }))
    // Two concurrent read-modify-writes to the same file, each touching a
    // different field. mutateTask's read and write are not adjacent (the write
    // awaits a rename), so without serialization under one key the second reads the
    // pre-first state and its write clobbers the first's field. With it, the
    // second reads fresh and both survive.
    await Promise.all([
      mutate('m', (t) => { t.title = 'first' }),
      mutate('m', (t) => { t.n = 1 }),
    ])
    const after = await readTask<Rec>(dir, 'm')
    expect(after).toMatchObject({ title: 'first', n: 1 })
  })

  it('runs queued mutations in call order', async () => {
    await writeTask(file('m'), rec({ id: 'm', title: '' }))
    // Each reads the title and appends a marker. Only a serialized
    // read-append-write yields 'abc'; overlapping reads would each start from ''
    // and the last writer would leave a single character.
    await Promise.all([
      mutate('m', (t) => { t.title += 'a' }),
      mutate('m', (t) => { t.title += 'b' }),
      mutate('m', (t) => { t.title += 'c' }),
    ])
    expect((await readTask<Rec>(dir, 'm'))?.title).toBe('abc')
  })

  it('one failed mutation does not wedge the file’s queue', async () => {
    await writeTask(file('m'), rec({ id: 'm', n: 0 }))
    const boom = mutate('m', () => {
      throw new Error('boom')
    })
    await expect(boom).rejects.toThrow('boom')
    // A subsequent mutation on the same file still runs and persists.
    await mutate('m', (t) => { t.n = 7 })
    expect((await readTask<Rec>(dir, 'm'))?.n).toBe(7)
  })

  it('rejects when the file is missing', async () => {
    await expect(mutate('absent', () => {})).rejects.toThrow()
  })

  it('rejects on invalid JSON without writing', async () => {
    await writeFile(file('bad'), 'not json')
    await expect(mutate('bad', () => {})).rejects.toThrow()
    // The bad file is left untouched (no partial write).
    expect(await readFile(file('bad'), 'utf8')).toBe('not json')
  })


  it('queues a mutation behind a lock held under its key', async () => {
    await writeTask(file('m'), rec({ id: 'm' }))
    const order: string[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = withMutationLock('project/task', async () => {
      order.push('first-start')
      await held
      order.push('first-end')
    })
    const second = mutateTask<Rec>(file('m'), () => {
      order.push('second')
    }, { key: 'project/task' })
    // Long enough for an unqueued mutation's file read to finish, so one that
    // ignored the key would push 'second' before the release.
    await new Promise((r) => setTimeout(r, 50))
    expect(order).toEqual(['first-start'])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second'])
  })
})

describe('drainMutationLocks', () => {
  it('waits for in-flight, chained, and mid-drain locks to settle, including rejections', async () => {
    await drainMutationLocks()

    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const settled: string[] = []
    let midDrain: Promise<void> | undefined
    const first = withMutationLock('drain-a', async () => {
      await held
      midDrain = withMutationLock('drain-b', async () => {
        await new Promise((r) => setImmediate(r))
        settled.push('mid-drain')
      })
      settled.push('first')
      throw new Error('boom')
    }).catch(() => {})
    const second = withMutationLock('drain-a', async () => {
      settled.push('second')
    })

    let drained = false
    const draining = drainMutationLocks().then(() => {
      drained = true
    })
    try {
      await new Promise((r) => setImmediate(r))
      expect(drained).toBe(false)
    } finally {
      release()
    }

    await draining
    expect(drained).toBe(true)
    expect(settled).toEqual(['first', 'second', 'mid-drain'])
    await Promise.all([first, second, midDrain])
  })
})

describe('queueMutation', () => {
  const queuedKeys = new Set<string>()
  const queue = (id: string, fn: (t: Rec) => void, delayMs = 200) => {
    queuedKeys.add(id)
    queueMutation<Rec>(file(id), fn, { key: id, delayMs })
  }
  const watchWrites = (id: string) => {
    const target = file(id)
    let count = 0
    let onWrite: (() => void) | null = null
    const stop = observeWrites((written) => {
      if (written !== target) return
      count++
      onWrite?.()
      onWrite = null
    })
    return {
      get count() {
        return count
      },
      nextWrite: () => new Promise<void>((resolve) => { onWrite = resolve }),
      stop,
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(async () => {
    for (const k of queuedKeys) discardPendingMutations(k)
    queuedKeys.clear()
    vi.useRealTimers()
    await drainMutationLocks()
  })

  it('coalesces queued mutations into one disk write on a fixed window from the first op', async () => {
    await writeTask(file('q'), rec({ id: 'q', title: '', n: 0 }))
    const log = watchWrites('q')
    try {
      queue('q', (t) => { t.title += 'a' })
      vi.advanceTimersByTime(100)
      queue('q', (t) => { t.title += 'b' })
      queue('q', (t) => { t.n = 2 })
      expect(log.count).toBe(0)

      const flushed = log.nextWrite()
      vi.advanceTimersByTime(100)
      await flushed
      expect(log.count).toBe(1)
      expect(await readTask<Rec>(dir, 'q')).toMatchObject({ title: 'ab', n: 2 })
    } finally {
      log.stop()
    }
  })

  it('drains queued mutations ahead of an immediate mutateTask in one write', async () => {
    await writeTask(file('q'), rec({ id: 'q', title: '' }))
    const log = watchWrites('q')
    try {
      queue('q', (t) => { t.title += 'a' })
      queue('q', (t) => { t.title += 'b' })
      await mutateTask<Rec>(file('q'), (t) => { t.title += 'c' }, { key: 'q' })
      expect(log.count).toBe(1)
      expect((await readTask<Rec>(dir, 'q'))?.title).toBe('abc')

      vi.advanceTimersByTime(500)
      await drainMutationLocks()
      expect(log.count).toBe(1)
    } finally {
      log.stop()
    }
  })

  it('flushes queued mutations on drainMutationLocks and drops them on discardPendingMutations', async () => {
    await writeTask(file('q1'), rec({ id: 'q1', n: 0 }))
    await writeTask(file('q2'), rec({ id: 'q2', n: 0 }))
    queue('q1', (t) => { t.n = 5 }, 60_000)
    queue('q2', (t) => { t.n = 9 })
    discardPendingMutations('q2')

    await drainMutationLocks()
    expect((await readTask<Rec>(dir, 'q1'))?.n).toBe(5)
    vi.advanceTimersByTime(500)
    await drainMutationLocks()
    expect((await readTask<Rec>(dir, 'q2'))?.n).toBe(0)
  })
})
