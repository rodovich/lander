// The API server's lifecycle decisions, kept apart from api-watch.mjs so they can
// be unit-tested with an injected spawner and check (no real processes).
//
// Every start goes through a cycle: run `preflight()` (does the server's module
// graph import?), and only if it passes stop the current server and spawn a new
// one. A failed check leaves the current server serving, so an edit that can't
// load — a deleted module still imported, a removed export — never stops it.
// Unlike the daemon's handoff, the old server must be gone before the new one
// starts: both would bind the same port, and the server is the single writer of
// task JSON.
//
// `spawn()` returns a child-process-like EventEmitter that emits 'exit' and has
// `.kill(signal)`. `preflight()` resolves `{ ok: true }` or `{ ok: false, error }`.

// The server's source: everything server/index.ts imports outside server/ is in
// shared/ (api-supervisor.test.ts holds the server to that).
export const API_SOURCE_DIRS = ['server', 'shared']

export function createApiSupervisor({
  spawn,
  preflight,
  // How long a stopped server gets to drain before SIGKILL. Above the server's
  // own 3s force-exit, and well under the daemon's 15s reconnect grace.
  stopTimeoutMs = 5_000,
  // An exit this soon after spawning counts toward a crash loop. Generous,
  // because the server's boot sweep runs before it listens.
  crashWindowMs = 30_000,
  respawnBackoffMs = 1_000,
  respawnBackoffMaxMs = 10_000,
  crashLoopThreshold = 3,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
}) {
  let current = null
  const stopping = new Map()
  let inCycle = false
  // A change arrived after the running cycle's check started, so what that
  // check passed may not be what is on disk now.
  let dirty = false
  let respawnTimer = null
  let shuttingDown = false
  let crashes = 0

  const sendSignal = (child, sig) => {
    try {
      child?.kill(sig)
    } catch {}
  }
  const describeExit = (code, signal) => `code ${code}, signal ${signal ?? 'none'}`

  function spawnChild() {
    const startedAt = now()
    const child = spawn()
    log(`api process started (pid ${child.pid})`)
    child.on('exit', (code, signal) => {
      const settle = stopping.get(child)
      if (settle) {
        stopping.delete(child)
        settle()
        return
      }
      if (child !== current) return
      current = null
      if (shuttingDown) return
      crashes = now() - startedAt < crashWindowMs ? crashes + 1 : 0
      const delay = Math.min(crashes * respawnBackoffMs, respawnBackoffMaxMs)
      log(
        crashes >= crashLoopThreshold
          ? `api CRASH LOOP: exited within ${crashWindowMs}ms of startup ${crashes} ` +
              `times in a row (${describeExit(code, signal)}); the API is DOWN. ` +
              `Fix the error in the dev terminal; retrying in ${delay}ms.`
          : `api exited (${describeExit(code, signal)}); restarting in ${delay}ms`,
      )
      respawnTimer = setTimer(() => {
        respawnTimer = null
        // A running cycle ends by spawning a server or logging why it couldn't.
        if (!shuttingDown && current === null && !inCycle) void cycle()
      }, delay)
      respawnTimer?.unref?.()
    })
    return child
  }

  function stop(child) {
    return new Promise((resolve) => {
      const force = setTimer(() => sendSignal(child, 'SIGKILL'), stopTimeoutMs)
      force?.unref?.()
      stopping.set(child, () => {
        clearTimer(force)
        resolve()
      })
      sendSignal(child, 'SIGTERM')
    })
  }

  async function cycle() {
    inCycle = true
    dirty = false
    try {
      const checkedAt = now()
      const result = await preflight()
      const took = `${now() - checkedAt}ms`
      if (shuttingDown) return
      // The finally checks the newer edit before anything is stopped.
      if (dirty) {
        log(`import check discarded after ${took}: a newer edit arrived`)
        return
      }
      if (!result.ok) {
        log(
          `api not restarted: the server does not import; ${current ? 'the running one keeps serving' : 'the API is DOWN'} ` +
            `(checked in ${took}).\n${result.error}\nThe next server edit retries.`,
        )
        return
      }
      log(`import check passed in ${took}`)
      clearTimer(respawnTimer)
      respawnTimer = null
      const old = current
      current = null
      if (old) await stop(old)
      if (shuttingDown) return
      current = spawnChild()
    } finally {
      inCycle = false
      if (dirty && !shuttingDown) void cycle()
    }
  }

  function change() {
    if (shuttingDown) return
    // A deliberate edit is a fresh start, not part of a crash loop.
    crashes = 0
    if (inCycle) dirty = true
    else void cycle()
  }

  // Stop the server, resolving once every server this supervisor started has
  // exited, so the port is free when it resolves.
  function shutdown() {
    shuttingDown = true
    clearTimer(respawnTimer)
    respawnTimer = null
    const exits = [...stopping.keys()].map(
      (child) => new Promise((resolve) => child.once('exit', resolve)),
    )
    if (current) exits.push(stop(current))
    current = null
    return Promise.all(exits)
  }

  return {
    start: change,
    change,
    shutdown,
    get current() {
      return current
    },
  }
}
