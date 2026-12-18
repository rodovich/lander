import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { API_SOURCE_DIRS, createApiSupervisor } from './api-supervisor.mjs'

type FakeChild = EventEmitter & {
  pid: number
  kill: (sig?: string) => void
  signals: string[]
  exit: (code?: number, signal?: string | null) => void
}
type Check = { ok: true } | { ok: false; error: string }

// A fake spawner, a deterministic clock, and an import check each test settles by
// hand, so the order of check, stop and spawn is observable.
function makeHarness() {
  let nowMs = 0
  const timers = new Map<object, { fn: () => void; at: number }>()
  const setTimer = (fn: () => void, delay: number) => {
    const handle = { unref() {} }
    timers.set(handle, { fn, at: nowMs + delay })
    return handle
  }
  const clearTimer = (handle: object | null) => {
    if (handle) timers.delete(handle)
  }
  const advance = async (ms: number) => {
    nowMs += ms
    for (const [handle, t] of [...timers])
      if (t.at <= nowMs) {
        timers.delete(handle)
        t.fn()
      }
    await flush()
  }

  const spawned: FakeChild[] = []
  const spawn = (): FakeChild => {
    const child = new EventEmitter() as FakeChild
    child.pid = spawned.length + 1
    child.signals = []
    child.kill = (sig = 'SIGTERM') => {
      child.signals.push(sig)
    }
    child.exit = (code = 0, signal: string | null = null) => child.emit('exit', code, signal)
    spawned.push(child)
    return child
  }

  const checks: ((result: Check) => void)[] = []
  const preflight = () => new Promise<Check>((resolve) => checks.push(resolve))
  const settleCheck = async (result: Check) => {
    checks.shift()!(result)
    await flush()
  }

  const logs: string[] = []
  const sup = createApiSupervisor({
    spawn,
    preflight,
    now: () => nowMs,
    setTimer,
    clearTimer,
    stopTimeoutMs: 5_000,
    crashWindowMs: 30_000,
    respawnBackoffMs: 1_000,
    respawnBackoffMaxMs: 10_000,
    crashLoopThreshold: 3,
    log: (m: string) => logs.push(m),
  })
  return { sup, spawned, checks, settleCheck, advance, logs }
}

const flush = () => new Promise((r) => setTimeout(r, 0))
const pass: Check = { ok: true }
const fail: Check = { ok: false, error: 'Cannot find module ./gone' }

async function running() {
  const h = makeHarness()
  h.sup.start()
  await h.settleCheck(pass)
  return h
}

describe('api supervisor', () => {
  it('starts a server only after the import check passes', async () => {
    const { sup, spawned, checks, settleCheck } = makeHarness()
    sup.start()
    expect(checks).toHaveLength(1)
    expect(spawned).toHaveLength(0)
    await settleCheck(pass)
    expect(spawned).toHaveLength(1)
    expect(sup.current).toBe(spawned[0])
  })

  it('keeps the running server when an edit does not import', async () => {
    const { sup, spawned, settleCheck, logs } = await running()
    sup.change()
    await settleCheck(fail)
    expect(spawned).toHaveLength(1)
    expect(spawned[0].signals).toEqual([])
    expect(sup.current).toBe(spawned[0])
    expect(logs.at(-1)).toContain('Cannot find module ./gone')
  })

  it('starts the new server only once the old one has exited', async () => {
    const { sup, spawned, settleCheck } = await running()
    sup.change()
    await settleCheck(pass)
    expect(spawned[0].signals).toEqual(['SIGTERM'])
    expect(spawned).toHaveLength(1)
    spawned[0].exit(0)
    await flush()
    expect(spawned).toHaveLength(2)
    expect(sup.current).toBe(spawned[1])
  })

  it('kills a server that does not exit within the stop timeout', async () => {
    const { sup, spawned, settleCheck, advance } = await running()
    sup.change()
    await settleCheck(pass)
    await advance(5_000)
    expect(spawned[0].signals).toEqual(['SIGTERM', 'SIGKILL'])
    spawned[0].exit(null as unknown as number, 'SIGKILL')
    await flush()
    expect(spawned).toHaveLength(2)
  })

  it('checks an edit that lands during a check before stopping anything', async () => {
    const { sup, spawned, checks, settleCheck } = await running()
    sup.change()
    sup.change()
    expect(checks).toHaveLength(1)
    await settleCheck(pass)
    expect(spawned[0].signals).toEqual([])
    expect(checks).toHaveLength(1)
    await settleCheck(fail)
    expect(spawned).toHaveLength(1)
    expect(sup.current).toBe(spawned[0])
  })

  it('checks again when an edit lands while the old server drains', async () => {
    const { sup, spawned, checks, settleCheck } = await running()
    sup.change()
    await settleCheck(pass)
    sup.change() // the old server is still draining
    spawned[0].exit(0)
    await flush()
    expect(spawned).toHaveLength(2)
    expect(checks).toHaveLength(1)
    await settleCheck(pass)
    expect(spawned[1].signals).toEqual(['SIGTERM'])
  })

  it('restarts a server that exits on its own, checking first', async () => {
    const { spawned, checks, settleCheck, advance, logs } = await running()
    await advance(60_000)
    spawned[0].exit(1)
    expect(logs.at(-1)).toContain('restarting in 0ms')
    await advance(0)
    expect(checks).toHaveLength(1)
    await settleCheck(pass)
    expect(spawned).toHaveLength(2)
  })

  it('counts a crash late in a slow boot toward a crash loop', async () => {
    const { spawned, settleCheck, advance, logs } = await running()
    await advance(20_000)
    spawned[0].exit(1)
    expect(logs.at(-1)).toContain('restarting in 1000ms')
  })

  it('backs off and reports a crash loop', async () => {
    const { spawned, settleCheck, advance, logs } = await running()
    spawned[0].exit(1)
    await advance(1_000)
    await settleCheck(pass)
    spawned[1].exit(1)
    await advance(2_000)
    await settleCheck(pass)
    spawned[2].exit(1)
    expect(logs.at(-1)).toContain('CRASH LOOP')
    expect(logs.at(-1)).toContain('retrying in 3000ms')
  })

  it('starts one server when an edit lands during a crash backoff', async () => {
    const { sup, spawned, checks, settleCheck, advance } = await running()
    spawned[0].exit(1)
    sup.change()
    await settleCheck(pass)
    expect(spawned).toHaveLength(2)
    await advance(10_000) // the cancelled respawn never fires
    expect(checks).toHaveLength(0)
    expect(spawned).toHaveLength(2)
  })

  it('logs each check with how long it took, and each server started', async () => {
    const { sup, spawned, settleCheck, advance, logs } = await running()
    expect(logs).toEqual(['import check passed in 0ms', 'api process started (pid 1)'])
    logs.length = 0
    sup.change()
    sup.change()
    await advance(1_000)
    await settleCheck(fail)
    expect(logs).toEqual(['import check discarded after 1000ms: a newer edit arrived'])
    await advance(200)
    await settleCheck(pass)
    expect(logs.at(-1)).toBe('import check passed in 200ms')
    spawned[0].exit(0)
    await flush()
    expect(logs.at(-1)).toBe('api process started (pid 2)')
  })

  it('says the API is down when an edit is refused with no server running', async () => {
    const { sup, spawned, settleCheck, logs } = await running()
    spawned[0].exit(1)
    sup.change()
    await settleCheck(fail)
    expect(logs.at(-1)).toContain('the API is DOWN')
  })

  it('resolves shutdown once the server has exited, spawning nothing more', async () => {
    const { sup, spawned, checks, settleCheck } = await running()
    sup.change()
    let done = false
    void sup.shutdown().then(() => (done = true))
    expect(spawned[0].signals).toEqual(['SIGTERM'])
    await settleCheck(pass)
    expect(done).toBe(false)
    spawned[0].exit(0)
    await flush()
    expect(done).toBe(true)
    expect(spawned).toHaveLength(1)
    sup.change()
    expect(checks).toHaveLength(0)
  })

  it('kills a server that outlasts the stop timeout on shutdown', async () => {
    const { sup, spawned, advance } = await running()
    void sup.shutdown()
    await advance(5_000)
    expect(spawned[0].signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
})

// api-watch.mjs restarts the server on edits under API_SOURCE_DIRS only, so an
// imported module outside them would load stale until some other edit.
describe('API_SOURCE_DIRS', () => {
  it('holds every module the server imports at runtime', () => {
    const outside: string[] = []
    let seen = 0
    for (const dir of API_SOURCE_DIRS)
      for (const name of readdirSync(dir, { recursive: true }) as string[]) {
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue
        const file = path.join(dir, name)
        const source = readFileSync(file, 'utf8')
        for (const m of source.matchAll(/^\s*(import|export)\s+(type\s+)?[^'"]*?from\s+['"](\.[^'"]+)['"]/gm)) {
          if (m[2]) continue
          seen++
          const target = path.relative('.', path.resolve(path.dirname(file), m[3]))
          if (!API_SOURCE_DIRS.some((d) => target.startsWith(d + path.sep)))
            outside.push(`${file} → ${m[3]}`)
        }
      }
    expect(seen).toBeGreaterThan(20)
    expect(outside).toEqual([])
  })
})
