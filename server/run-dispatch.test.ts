import {
  mkdir,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { WebSocket } from 'ws'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import {
  attachDaemonServer,
  closeRunChannel,
  daemonConnected,
  daemonServes,
} from './daemon'
import { clearAnnouncedFlows } from './flows'
import type { RevivedMarker, ScheduledRide } from './protocol'
import {
  AT,
  TEST_FLOWS,
  UI_TOKEN,
  app,
  dataRoot,
  post,
  releaseCheckoutIfAtRest,
  settled,
  slug,
  tasksDir,
  writesDuring,
} from './test-server'

// A daemon that dies mid-turn (a supervisor max-drain SIGTERM, a crash) can't
// settle its own runs; the server crashes the abandoned run once the reconnect
// grace lapses. That platform kill must wedge the task with a retry ask — not
// leave it silently waiting like an interrupt would. Driven end to end over a real
// attachDaemonServer with a fake daemon that HOLDS runs open (never sends a done),
// so the only way its run ends is a crash. A user interrupt (the status PATCH
// path) must keep its no-ask semantics.
describe('platform-kill wedge (daemon vanishes mid-run)', () => {
  let http: Server
  let ws: WebSocket
  const received: { type: string; runId?: string; taskId?: string; project?: string }[] = []
  // The platform-kill retry ask's prompts (index.ts PLATFORM_KILL_PROMPT_*) —
  // pinned here as the user-facing contract. The prompt states the kill rather
  // than asking about it: the options are the question, and the prompt stays
  // behind as the record once they're gone.
  const KILL_PROMPT =
    'This ride was killed when the daemon running it stopped while work was in flight.'
  const RESTART_PROMPT =
    'This ride was killed when lander restarted while work was in flight.'
  // When true, the fake daemon answers an interrupt with a clean interrupted done,
  // mirroring the real daemon's stop → done{interrupted:true}. Off during the
  // crash test (which ends the run by disconnecting, not interrupting).
  let answerInterrupt = false

  type Raw = Record<string, unknown>
  const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
    const start = Date.now()
    while (Date.now() - start < ms) {
      if (pred()) return
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('waitFor timed out')
  }
  const readRaw = async (id: string): Promise<Raw> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))
  // Poll the persisted task file until `pred` holds (real timers only).
  const waitForRaw = async (
    id: string,
    pred: (raw: Raw) => boolean,
    ms = 3000,
  ): Promise<Raw> => {
    const start = Date.now()
    let last: Raw | undefined
    while (Date.now() - start < ms) {
      last = await readRaw(id)
      if (pred(last)) return last
      await new Promise((r) => setTimeout(r, 10))
    }
    // Say what the task actually looked like: "timed out" alone can't distinguish
    // "the state never arrived" from "it arrived in a shape the predicate didn't
    // match", and those want opposite fixes.
    throw new Error(
      `waitForRaw timed out after ${ms}ms; last saw ` +
        `status=${String(last?.status)} runId=${String(last?.runId)} ` +
        `retry=${JSON.stringify(last?.retry)}`,
    )
  }
  const asksOf = (raw: Raw): Raw[] =>
    ((raw.items as Raw[]) ?? []).filter((i) => i.kind === 'ask')
  const startRuns = (id: string) =>
    received.filter((m) => m.type === 'start-run' && m.taskId === id)

  async function seed(id: string, over: Raw = {}): Promise<void> {
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Kill task',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${id}`,
        shape: 2,
        items: [],
        rides: [],
        ...over,
      }),
    )
  }

  // Connect (or reconnect) the fake daemon and wait until the server routes this
  // project's runs to it. Called once up front, and again by the tests that end by
  // disconnecting it to stage a crash.
  async function connectDaemon(): Promise<void> {
    const port = (http.address() as AddressInfo).port
    ws = new WebSocket(`ws://localhost:${port}/daemon?token=${UI_TOKEN}`)
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => resolve())
    })
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString()) as {
        type: string
        runId?: string
        taskId?: string
        project?: string
      }
      received.push(msg)
      // Runs are held open (no done for start-run). Only interrupts get a reply,
      // and only when the current test opts in.
      if (msg.type === 'interrupt' && answerInterrupt)
        ws.send(
          JSON.stringify({
            type: 'done',
            runId: msg.runId,
            exitCode: 0,
            interrupted: true,
            stderr: '',
          }),
        )
    })
    ws.send(
      JSON.stringify({
        type: 'register',
        projects: [{ slug }],
        draining: false,
        runs: [],
        flows: TEST_FLOWS,
      }),
    )
    // The register handler records the slugs we serve — its landing confirms the
    // server routes this project's runs to us.
    await waitFor(() => daemonServes(slug))
  }

  // Disconnect the daemon and expire the reconnect grace, so the server gives up
  // on the run it abandoned and crashes it. Only setTimeout is faked, so real
  // WS/fs I/O still flows and setImmediate stays a genuine event-loop yield.
  async function killDaemon(): Promise<void> {
    // Fake timers go in FIRST and stay in: the grace timer has to be armed while
    // they're installed for advanceTimersByTime to reach it. A timer already
    // scheduled on the real clock would just sit there.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    ws.close()
    // Yield real I/O ticks until the server has registered the disconnect and
    // armed that timer. Bound this by the wall clock rather than by a tick count:
    // a fixed budget buys less and less real time as the suite gets busier, and
    // exhausting it here used to fall through silently — the grace timer would
    // then be armed *after* we stopped faking, so it never fired, and the failure
    // surfaced downstream as the caller's own poll timing out. Only setTimeout is
    // faked, so Date.now() and setImmediate are still real.
    const deadline = Date.now() + 10_000
    while (daemonConnected() && Date.now() < deadline)
      await new Promise((r) => setImmediate(r))
    if (daemonConnected()) {
      vi.useRealTimers()
      throw new Error(
        'killDaemon: server never registered the disconnect, so the reconnect ' +
          'grace timer was never armed',
      )
    }
    // Alternate advancing with real yields instead of advancing once. The daemon
    // going away and the grace timer being armed are not the same tick: the
    // disconnect is recorded first and reconcileGrace runs behind some I/O, so a
    // single advance can land in the window before the timer exists. It would
    // then be armed on the fake clock we are about to uninstall — and a
    // fake-armed timer that never gets advanced simply never fires, which
    // surfaced as the task sitting at status=riding until the caller's poll gave
    // up. Each yield lets pending work arm its timer; each advance fires it.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      await new Promise((r) => setImmediate(r))
    }
    vi.useRealTimers()
  }

  beforeAll(async () => {
    await mkdir(tasksDir, { recursive: true })
    http = createServer()
    attachDaemonServer(http, { token: UI_TOKEN })
    await new Promise<void>((r) => http.listen(0, r))
    await connectDaemon()
  })

  afterAll(async () => {
    vi.useRealTimers()
    if (ws.readyState === ws.OPEN)
      await new Promise<void>((r) => {
        ws.on('close', () => r())
        ws.close()
      })
    await new Promise<void>((r) => http.close(() => r()))
  })

  // Drop each test's run channel once it's finished with it. Run channels are
  // module state shared by every suite in this file, and an open one with no live
  // owner keeps the server's reconnect-grace timer armed. That timer is armed on
  // the REAL clock, and reconcileGrace won't replace an existing one — so a
  // leaked channel from an earlier test made the next killDaemon unable to arm a
  // FAKE timer it could advance, leaving that test to wait out the real 15s
  // grace. It showed up as this suite occasionally taking 16s instead of 2.6s,
  // and as an outright failure whenever the per-test budget ran out first.
  //
  // The wire is not enough to find them all. A test that ends by answering a
  // retry-now re-drives the task while this suite has the daemon disconnected,
  // so the server opens that run's channel and `start-run` finds nobody to send
  // it to — no message, nothing to close by. Take the ids off disk as well, so a
  // run nobody was ever told about is dropped too.
  afterEach(async () => {
    answerInterrupt = false
    for (const m of received)
      if (m.type === 'start-run' && m.runId) closeRunChannel(m.runId)
    received.length = 0
    for (const f of await readdir(tasksDir).catch(() => [])) {
      if (!f.endsWith('.json')) continue
      const raw = await readRaw(f.slice(0, -'.json'.length)).catch(() => null)
      if (raw?.runId) closeRunChannel(String(raw.runId))
    }
  })

  it.each([
    ['is mid-turn', 'wt-turn', { runId: 'run-wt-turn-sharer' }],
  ])('keeps a worktree while a task sharing it %s, and releases it after', async (_label, p, holding) => {
    const released = () =>
      received
        .filter((m) => m.type === 'release-checkout' && m.taskId?.startsWith(p))
        .map((m) => m.taskId)
    await seed(`${p}-owner`, { status: 'landed' })
    await seed(`${p}-sharer`, { worktreeOf: `${p}-owner`, ...holding })
    await seed(`${p}-idle-sharer`, { worktreeOf: `${p}-owner` })
    await seed(`${p}-control`, { status: 'landed' })
    await releaseCheckoutIfAtRest(slug, `${p}-owner`)
    // Sent after anything the owner's check sent, on the same socket.
    await releaseCheckoutIfAtRest(slug, `${p}-control`)
    await waitFor(() => released().includes(`${p}-control`))
    expect(released()).toEqual([`${p}-control`])

    await seed(`${p}-sharer`, { worktreeOf: `${p}-owner` })
    await releaseCheckoutIfAtRest(slug, `${p}-sharer`)
    await waitFor(() => released().includes(`${p}-owner`))
    expect(released()).toEqual([`${p}-control`, `${p}-owner`])
  })

  const landAsUser = (id: string) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'landed' }),
    })
  const managedBy = (parent: string) => ({ managed: true, spawnedBy: parent, spawnedByProject: slug })

  it('releases the worktrees of the managed tasks under a landed task, leaving their statuses', async () => {
    await seed('end-parent')
    await seed('end-child', managedBy('end-parent'))
    await seed('end-grandchild', { ...managedBy('end-child'), status: 'wedged' })
    expect((await landAsUser('end-parent')).status).toBe(200)
    for (const id of ['end-child', 'end-grandchild'])
      await waitFor(() =>
        received.some((m) => m.type === 'release-checkout' && m.taskId === id),
      )
    expect((await readRaw('end-child')).status).toBe('riding')
    expect((await readRaw('end-grandchild')).status).toBe('wedged')
  })

  it('stops the run of a managed task under an archived task, and archives it too', async () => {
    await seed('arch-stop-parent', { status: 'landed' })
    await seed('arch-stop-child', {
      ...managedBy('arch-stop-parent'),
      runId: 'run-arch-stop-child',
      rides: [{ id: 'run-arch-stop-child', startedAt: AT }],
    })
    const archived = post(`/api/${slug}/tasks/arch-stop-parent/archive`, {})
    await waitFor(() => received.some((m) => m.type === 'interrupt' && m.runId === 'run-arch-stop-child'))
    // The interrupt goes unanswered here, so close the ride the archive is waiting on.
    await seed('arch-stop-child', managedBy('arch-stop-parent'))
    expect((await archived).status).toBe(200)
    expect(await readdir(path.join(dataRoot, 'archived'))).toEqual(
      expect.arrayContaining(['arch-stop-parent.json', 'arch-stop-child.json']),
    )
  })

  it('stops the run of a managed task under a landed task', async () => {
    await seed('stop-parent')
    await seed('stop-child', {
      ...managedBy('stop-parent'),
      runId: 'run-stop-child',
      rides: [{ id: 'run-stop-child', startedAt: AT }],
    })
    expect((await landAsUser('stop-parent')).status).toBe(200)
    await waitFor(() => received.some((m) => m.type === 'interrupt' && m.runId === 'run-stop-child'))
    // The interrupt goes unanswered here, so close the ride the land is waiting on.
    await seed('stop-child', managedBy('stop-parent'))
  })

  it('wedges a turn of a managed task whose manager has landed, naming it', async () => {
    await seed('gate-parent', { status: 'landed' })
    await seed('gate-child', managedBy('gate-parent'))
    expect((await post(`/api/${slug}/tasks/gate-child/messages`, { message: 'go' })).status).toBe(200)
    const raw = await waitForRaw('gate-child', (r) => r.status === 'wedged')
    expect(raw.items as Raw[]).toContainEqual(
      expect.objectContaining({
        eventKind: 'wedged',
        reason: "This task can't take a turn: task gate-parent, which manages it, has landed.",
      }),
    )
    expect(asksOf(raw)).toEqual([])
    expect(startRuns('gate-child')).toEqual([])
  })

  // A flow reads its durable state as a free ride-in on start-run, and its
  // producer seeds the state-patch rev counter from what comes with it. Without
  // the revision, the server's applyStatePatch guard (`rev <= flowStateRev`)
  // would silently drop every ride's writes after the first — so the revision
  // has to reach the daemon, not just the blob. Runs first, on the daemon
  // beforeAll connected: the later tests in this block disconnect it to stage a
  // crash, and connecting a second one here would orphan a socket past teardown.
  it('rides flowState and its revision in on start-run', async () => {
    const id = 'flowstate-start'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Stateful task',
        status: 'idle',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
        flowState: { sessionId: 'sess-kept', phase: 'reviewing' },
        flowStateRev: 4,
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const started = startRuns(id)[0] as unknown as {
      runId: string
      flowState?: Record<string, unknown>
      flowStateRev?: number
    }
    expect(started.flowState).toEqual({
      sessionId: 'sess-kept',
      phase: 'reviewing',
    })
    expect(started.flowStateRev).toBe(4)
    expect(((await readRaw(id)).rides as Raw[])[0].flow).toBe('claude')

    // Settle it: this suite holds runs open by default, and an unfinished run
    // keeps the server's reduce loop alive past teardown.
    ws.send(
      JSON.stringify({
        type: 'done',
        runId: started.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  // The revival marker is one-shot: the drain that launches the reviving turn
  // takes it under the same lock that takes the queue, so the notice rides that
  // turn and nothing after it. Also runs on the beforeAll daemon, before the
  // tests that disconnect it.
  it('rides the revival marker in on start-run, once, then clears it', async () => {
    const id = 'revived-once'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Wedged task',
        status: 'wedged',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const first = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
    }
    expect(first.revived).toEqual({ from: 'wedged' })
    // Already gone from the record by the time the run was handed over.
    expect((await readRaw(id)).revived).toBeUndefined()

    // Settle the first run, then send again: the second turn is an ordinary one.
    ws.send(
      JSON.stringify({
        type: 'done',
        runId: first.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'again' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 2)
    const second = startRuns(id)[1] as unknown as {
      runId: string
      revived?: RevivedMarker
    }
    expect(second.revived).toBeUndefined()

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: second.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  // A relaunch usually seals the session while the run that asked for it is still
  // streaming. What that run writes afterward — live, or replayed on a reconnect —
  // belongs to the sealed session, and its failure is not the fresh session's to
  // retry. Also runs on the beforeAll daemon.
  it('ignores a sealed run’s session writes and failure', async () => {
    const id = 'sealed-mid-run'
    await seed(id, { status: 'idle' })
    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const sealed = startRuns(id)[0].runId!

    expect(
      (await post(`/api/${slug}/tasks/${id}/relaunch`, { message: 'start over' })).status,
    ).toBe(200)
    for (const msg of [
      { type: 'session', sessionId: 'sess-sealed' },
      { type: 'turn-context', context: 'sealed context' },
      {
        type: 'state-patch',
        ops: [{ op: 'set', path: ['sessionId'], value: 'sess-sealed' }],
        rev: 1,
      },
      { type: 'done', exitCode: 1, interrupted: false, stderr: 'boom' },
    ])
      ws.send(JSON.stringify({ ...msg, runId: sealed }))

    await waitFor(() => startRuns(id).length === 2)
    const fresh = startRuns(id)[1] as unknown as {
      runId: string
      sessionId?: string
      flowState?: unknown
      prompt: string
    }
    expect(fresh.sessionId).toBeUndefined()
    expect(fresh.flowState).toBeUndefined()
    expect(fresh.prompt).toContain('start over')
    const raw = await readRaw(id)
    expect(asksOf(raw)).toEqual([])

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: fresh.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  it('marks the open ride while its run waits on background work', async () => {
    const id = 'waiting-ride'
    await seed(id, { status: 'idle' })
    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const runId = startRuns(id)[0].runId!
    const rideOf = (r: Record<string, any>) =>
      (r.rides as Record<string, any>[]).find((ride) => ride.id === runId)

    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: true }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === true)
    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: false }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === undefined)

    // A run stopped mid-wait closes its ride without a last waiting message.
    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: true }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === true)
    ws.send(
      JSON.stringify({ type: 'done', runId, exitCode: 0, interrupted: true, stderr: '' }),
    )
    await waitForRaw(id, (r) => !r.runId)
    expect(rideOf(await readRaw(id))).not.toHaveProperty('waiting')
  })

  // The human answering supersedes the time they or the task scheduled; an await
  // is a real dependency on sibling tasks that no message cancels.
  it('a human message clears a scheduled time, keeps the await, and says both', async () => {
    const id = 'revived-paced'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Paced task',
        // Stored `riding` with no open ride IS paced — the collapsed
        // vocabulary. Both triggers armed at once, which `lander ride --after
        // --time` produces and which is the only way to watch the split.
        status: 'riding',
        scheduledFor: until,
        waitingFor: ['sibling-x'],
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    // The notice names the time, so scheduling it again is one actionable step
    // rather than a guess.
    expect(run.revived).toEqual({ waitingUntil: new Date(until).toLocaleString() })
    expect(run.scheduledRide).toEqual({ awaiting: ['sibling-x'] })

    const raw = await readRaw(id)
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toEqual(['sibling-x'])

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: run.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  const taskHeaders = (actor: string) => ({
    'content-type': 'application/json',
    'x-lander-task': actor,
    'x-lander-project': slug,
    'x-lander-token': `token-${actor}`,
  })
  const sendAs = (sender: string, id: string, body: Record<string, unknown>) =>
    app.request(`/api/${slug}/tasks/${id}/messages`, {
      method: 'POST',
      headers: taskHeaders(sender),
      body: JSON.stringify(body),
    })
  const patchAs = (actor: string, id: string, body: Record<string, unknown>) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: taskHeaders(actor),
      body: JSON.stringify(body),
    })
  const finish = (runId: string, exitCode = 0) =>
    ws.send(
      JSON.stringify({ type: 'done', runId, exitCode, interrupted: false, stderr: '' }),
    )

  it('a message from another task leaves the scheduled ride, and the turn is reminded', async () => {
    const sender = 'ride-sender'
    const id = 'ride-keeper'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await seed(sender)
    await seed(id, {
      scheduledFor: until,
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })

    expect((await sendAs(sender, id, { message: 'report' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    expect(run.revived).toBeUndefined()
    expect(run.scheduledRide).toEqual({ at: new Date(until).toLocaleString() })
    expect((await readRaw(id)).scheduledFor).toBe(until)

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // Its first turn is the launch the time was for, so keeping the time would
  // launch it twice.
  it('a message from another task clears the time of a deferred launch it starts', async () => {
    const sender = 'launch-sender'
    const id = 'deferred-launch'
    await seed(sender)
    await seed(id, {
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      waitingFor: ['launch-sibling'],
    })

    expect((await sendAs(sender, id, { message: 'start now' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      scheduledRide?: ScheduledRide
    }
    expect(run.scheduledRide).toBeUndefined()
    const raw = await readRaw(id)
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toBeUndefined()

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // Wedged by its own `lander wedge` after `lander ride`: nothing is queued
  // behind the time, so it is the task's own ride.
  it('a message from another task leaves a wedged task’s own ride', async () => {
    const sender = 'own-ride-sender'
    const id = 'own-ride-wedged'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await seed(sender)
    await seed(id, {
      status: 'wedged',
      scheduledFor: until,
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })

    expect((await sendAs(sender, id, { message: 'unblocked' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    expect(run.revived).toEqual({ from: 'wedged' })
    expect(run.scheduledRide).toEqual({ at: new Date(until).toLocaleString() })
    expect((await readRaw(id)).scheduledFor).toBe(until)

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // The message drives the queued retry now, so the time it waited for would
  // only ride a second, empty turn.
  it('a message from another task clears a wedged task’s deferred retry', async () => {
    const sender = 'retry-sender'
    const id = 'deferred-retry'
    await seed(sender)
    await seed(id, {
      status: 'wedged',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      queued: ['try again'],
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'error' }],
    })

    expect((await sendAs(sender, id, { message: 'status?' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    // Nothing lost, so nothing to schedule again.
    expect(run.revived).toEqual({ from: 'wedged' })
    expect(run.scheduledRide).toBeUndefined()
    expect((await readRaw(id)).scheduledFor).toBeUndefined()

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // A `send --await` that arrives mid-turn must not fire when that turn ends:
  // the turn that reads the message is the one that answers it.
  it('fires `send --await` on the turn that reads the message', async () => {
    const sender = 'notify-sender'
    const id = 'notify-recipient'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect(
      (await sendAs(sender, id, { message: 'answer me', await: true })).status,
    ).toBe(200)

    // The turn already running ends without the message: nobody is notified.
    finish(startRuns(id)[0].runId!)
    await waitFor(() => startRuns(id).length === 2)
    const reading = await readRaw(id)
    expect(reading.pendingNotify).toBeUndefined()
    expect(reading.notify).toEqual([sender])

    const second = startRuns(id)[1].runId!
    finish(second)
    const answered = await waitForRaw(id, (r) => !r.runId)
    expect(answered.pendingNotify).toEqual([
      expect.objectContaining({ to: sender, rideId: second }),
    ])
    expect(answered.notify).toBeUndefined()
  })

  // A message queued mid-turn still drives a turn after that turn fails.
  it('withdraws a failed turn’s retry ask when a queued message drives the next turn', async () => {
    const sender = 'requeue-sender'
    const id = 'requeue-after-error'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect((await sendAs(sender, id, { message: 'follow-up' })).status).toBe(200)

    finish(startRuns(id)[0].runId!, 1)
    await waitFor(() => startRuns(id).length === 2)
    finish(startRuns(id)[1].runId!, 1)
    const raw = await waitForRaw(id, (r) => !r.runId && r.status === 'wedged')
    expect(asksOf(raw).filter((a) => a.origin === 'retry')).toHaveLength(2)
    expect(
      asksOf(raw).filter((a) => a.origin === 'retry' && a.state === 'open'),
    ).toHaveLength(1)
  })

  it('un-wedges a task whose queued message drives the turn after a failure', async () => {
    const sender = 'requeue-revive-sender'
    const id = 'requeue-revive'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect((await sendAs(sender, id, { message: 'follow-up' })).status).toBe(200)

    finish(startRuns(id)[0].runId!, 1)
    await waitFor(() => startRuns(id).length === 2)
    expect((startRuns(id)[1] as { revived?: unknown }).revived).toEqual({ from: 'wedged' })
    finish(startRuns(id)[1].runId!)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('riding')
    expect(raw.revived).toBeUndefined()
    const events = (raw.items as Record<string, unknown>[])
      .filter((i) => i.kind === 'event')
      .map((i) => i.eventKind)
    expect(events).toEqual(expect.arrayContaining(['wedged', 'unwedged']))
  })

  // Runs before the crash test, which disconnects the shared daemon.
  it('a user PATCH interrupt wedges without a retry ask (semantics unchanged)', async () => {
    const id = 'kill-user-interrupt'
    await seed(id)
    answerInterrupt = true

    // Drive a turn; the daemon holds the run open, so the task is riding with a runId.
    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    // runTurn writes riding + runId before handing off the run.
    await waitForRaw(id, (raw) => !!raw.runId)

    // The human wedges the riding task from the UI: it interrupts the run, the
    // daemon answers a clean interrupted done, and the ride closes — no retry ask.
    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'wedged' }),
    })
    expect(res.status).toBe(200)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('wedged')
    expect(raw.retry).toBeUndefined()
    expect(asksOf(raw).some((a) => a.origin === 'retry')).toBe(false)
    answerInterrupt = false
  })

  // Pacing is the same interrupt without leaving the riding/paced superstate:
  // the PATCH answers once the ride has closed, so it serves back as paced.
  it('a user PATCH to paced interrupts the run and stays riding', async () => {
    const id = 'kill-user-pace'
    await seed(id)
    answerInterrupt = true

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    await waitForRaw(id, (raw) => !!raw.runId)

    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'paced' }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Raw).status).toBe('paced')
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
    expect(asksOf(raw).some((a) => a.origin === 'retry')).toBe(false)
    answerInterrupt = false
  })

  // A task that wedges itself keeps its run until the process exits, and Claude
  // keeps that process alive while background work it started is still running.
  // One pace must stop it, not just clear the wedge.
  it('a user PATCH to paced interrupts a run the task wedged itself during', async () => {
    const id = 'kill-self-wedged-pace'
    await seed(id)

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const runId = (await waitForRaw(id, (raw) => !!raw.runId)).runId

    const wedge = await patchAs(id, id, { status: 'wedged' })
    expect(wedge.status).toBe(200)
    const wedged = await readRaw(id)
    expect(wedged.status).toBe('wedged')
    expect(wedged.runId).toBe(runId)

    // Interrupts went unanswered until now, so one sent for the wedge would
    // have left the run open and would show up below as a second interrupt.
    answerInterrupt = true
    const pace = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'paced' }),
    })
    expect(pace.status).toBe(200)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(1)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
  })

  it('a parent task PATCH to paced interrupts its riding child, while an unrelated task does not', async () => {
    const parentId = 'pace-parent'
    const otherId = 'pace-unrelated'
    const childId = 'pace-child'
    await seed(parentId)
    await seed(otherId)
    await seed(childId, { spawnedBy: parentId, spawnedByProject: slug })

    expect((await post(`/api/${slug}/tasks/${childId}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(childId).length === 1)
    const runId = (await waitForRaw(childId, (raw) => !!raw.runId)).runId

    const refused = await patchAs(otherId, childId, { status: 'paced' })
    expect(refused.status).toBe(403)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(0)

    answerInterrupt = true
    const paced = await patchAs(parentId, childId, { status: 'paced' })
    expect(paced.status).toBe(200)
    expect(((await paced.json()) as Raw).status).toBe('paced')
    const raw = await waitForRaw(childId, (r) => !r.runId)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(1)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
    answerInterrupt = false
  })

  // The two tests below wait on the server's reconnect grace, and that wait is
  // usually instant but sometimes real. killDaemon fakes the clock so it can
  // expire the grace immediately — but reconcileGrace refuses to replace a timer
  // that is already armed (`if (graceTimer) return`), and an open run channel
  // with no live owner, left behind by any earlier suite in this file, keeps one
  // armed on the REAL clock. When that happens there is no fake timer to advance
  // and the grace genuinely takes its full 15 seconds.
  //
  // So both carry a budget that can absorb it. Measured: ~2.6s for the whole file
  // normally, ~16s when a stale timer forces the real wait. Trimming them back to
  // the 5s default reintroduces an intermittent failure that presents as an
  // unrelated timeout rather than as anything to do with the grace.
  it('crashes a run whose daemon vanished into a retry-ask wedge, and answering retries', async () => {
    const id = 'kill-platform'
    await seed(id)

    // Drive a turn; the daemon holds the run open (never a done).
    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    await waitForRaw(id, (raw) => !!raw.runId)

    // Past the grace, the run is unowned → crashed. reduceRunWs folds that in.
    await killDaemon()

    const raw = await waitForRaw(id, (r) => r.status === 'wedged', 25_000)
    expect(raw.status).toBe('wedged')
    // The ride closed as an error (a platform kill, not a user interrupt).
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('error')
    // Nothing streamed, and nothing is written in the agent's voice on its
    // behalf: the ask prompt is the kill's record.
    const flow = ((raw.items as Raw[]) ?? []).filter(
      (i) => i.kind === 'message' && i.role === 'flow',
    )
    expect(flow).toEqual([])
    // Wedged with a platform-kill retry ask naming the cause; nothing streamed, so
    // the turn is uncommitted and the ask offers a single Resend.
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask).toBeTruthy()
    expect(ask!.prompt).toBe(KILL_PROMPT)
    expect(raw.retry).toMatchObject({ committed: false, prompts: ['go'] })

    // Answering the retry re-drives: the un-received prompt is re-queued and the
    // task goes riding (the retry stash is consumed).
    const { res: answered, writes } = await writesDuring(id, () =>
      post(`/api/${slug}/tasks/${id}/asks/${String(ask!.id)}/answer`, {
        optionId: 'retry-now',
      }),
    )
    expect(answered.status).toBe(200)
    // Read off what the answer committed: the drain empties the queue as it
    // takes it, and the crashed turn is still writing this record besides.
    expect(writes.map((w) => w.queued)).toContainEqual(['go'])
    const after = await readRaw(id)
    expect(after.status).toBe('riding')
    expect(after.retry).toBeUndefined()
  }, 30_000)

  // A kill that lands mid-reply leaves the streamed text standing, so there's no
  // empty turn to fill and no synthetic error line — the ask's prompt carries the
  // record on its own (buildTimeline keeps rendering it once the form is gone).
  it('leaves a mid-reply kill to the ask prompt, with no error line over the streamed text', async () => {
    const id = 'kill-streamed'
    await seed(id)
    await connectDaemon()

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const raw0 = await waitForRaw(id, (r) => !!r.runId)

    // The turn streams a partial reply, then the daemon vanishes before its done.
    ws.send(
      JSON.stringify({
        type: 'update',
        runId: String(raw0.runId),
        seq: 1,
        steps: [],
        finalText: 'partial reply',
        usageChanged: false,
      }),
    )
    await waitForRaw(id, (r) =>
      ((r.items as Raw[]) ?? []).some((i) => i.text === 'partial reply'),
    )
    await killDaemon()

    const raw = await waitForRaw(id, (r) => r.status === 'wedged', 25_000)
    // The streamed text stands alone: no error line appended over it, and none
    // written into it.
    const flow = ((raw.items as Raw[]) ?? []).filter(
      (i) => i.kind === 'message' && i.role === 'flow',
    )
    expect(flow.map((i) => i.text)).toEqual(['partial reply'])
    // Text streamed, so the turn counts as committed: the ask offers a nudge
    // rather than a re-send, and its prompt is the kill's record.
    expect(raw.retry).toMatchObject({ committed: true })
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask!.prompt).toBe(KILL_PROMPT)
    expect((ask!.form as { options: Raw[] }).options[0].label).toBe('Try again')

    // Answering settles the form but must not erase the prompt — it's the only
    // account of the kill the conversation has.

    const answer = await post(
      `/api/${slug}/tasks/${id}/asks/${String(ask!.id)}/answer`,
      { optionId: 'retry-now' },
    )
    expect(answer.status).toBe(200)
    const settled = asksOf(await readRaw(id)).find((a) => a.origin === 'retry')!
    expect(settled.state).toBe('answered')
    expect(settled.prompt).toBe(KILL_PROMPT)
  }, 30_000)

  // The same kill found on a reattach rather than watched live: the server comes
  // up holding a tracked run and no daemon claims it, because the daemon went
  // down with it — a whole-stack restart. The prompt must say that, not blame the
  // daemon alone. A message drives the task, whose reattach is the `resume` path.
  it('names a restart when a reattached run is never claimed', async () => {
    const id = 'kill-restart'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Kill task',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [{ id: 'r-restart', startedAt: AT }],
        runId: 'run-kill-restart',
        runCursor: 0,
      }),
    )

    // The run has no owner whatever the daemon's state, so the reattach arms the
    // grace; advance it on a fake clock until the crash lands.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let raw: Raw
    try {
      const posted = post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })
      const deadline = Date.now() + 10_000
      do {
        await vi.advanceTimersByTimeAsync(30_000)
        await new Promise((r) => setImmediate(r))
        raw = await readRaw(id)
      } while (
        !asksOf(raw).some((a) => a.origin === 'retry') &&
        Date.now() < deadline
      )
      expect((await posted).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
    // The queued 'go' drives a turn as soon as the crash wedges the task, so the
    // wedge shows in the record's events and retry ask, not its status.
    expect(raw.items as Record<string, unknown>[]).toContainEqual(
      expect.objectContaining({ kind: 'event', eventKind: 'wedged' }),
    )
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask!.prompt).toBe(RESTART_PROMPT)
    closeRunChannel('run-kill-restart')
  }, 30_000)
})

// C6's dispatch gate, end to end over a real attachDaemonServer. The invariant:
// a task is never dispatched to a daemon that hasn't announced its flow. The
// failure it prevents is the silent one — a task whose flow the daemon lacks
// running as claude and executing the prompt anyway.
describe('flow dispatch gate', () => {
  let http: Server
  let ws: WebSocket
  const received: Record<string, unknown>[] = []

  const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
    const start = Date.now()
    while (Date.now() - start < ms) {
      if (pred()) return
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('waitFor timed out')
  }
  const readRaw = async (id: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))
  const waitForRaw = async (
    id: string,
    pred: (raw: Record<string, unknown>) => boolean,
    ms = 5000,
  ): Promise<Record<string, unknown>> => {
    const start = Date.now()
    let last: Record<string, unknown> | undefined
    while (Date.now() - start < ms) {
      last = await readRaw(id)
      if (pred(last)) return last
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(`waitForRaw timed out; last status=${String(last?.status)}`)
  }

  async function seed(id: string, fields: Record<string, unknown>): Promise<void> {
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        title: 'Gate task',
        status: 'paced',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
        ...fields,
      }),
    )
  }

  // Announce exactly `flows`, so the gate has something real to disagree with.
  async function connect(flows: string[]): Promise<void> {
    const port = (http.address() as AddressInfo).port
    ws = new WebSocket(`ws://localhost:${port}/daemon?token=${UI_TOKEN}`)
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => resolve())
    })
    ws.on('message', (d) => received.push(JSON.parse(d.toString())))
    ws.send(
      JSON.stringify({
        type: 'register',
        projects: [{ slug }],
        draining: false,
        runs: [],
        flows: flows.map((name) => ({
          scope: 'bundled',
          meta: {
            api: 1,
            name,
            description: name,
            driver: true,
            capabilities: {
              worktrees: false,
              grants: { task: false, project: false },
              usageSnapshot: false,
              rateLimitRetry: false,
              reportsCost: false,
            },
          },
        })),
      }),
    )
    await waitFor(() => daemonServes(slug))
  }

  beforeAll(async () => {
    // Created lazily by task creation elsewhere in this file, so seed() alone
    // can't rely on it (notably when this describe runs under a -t filter).
    await mkdir(tasksDir, { recursive: true })
    http = createServer()
    attachDaemonServer(http, { token: UI_TOKEN })
    await new Promise<void>((r) => http.listen(0, r))
  })

  afterAll(async () => {
    ws?.close()
    await new Promise<void>((r) => http.close(() => r()))
  })

  // Run channels are module state shared by every suite in this file, and an
  // open one with no live owner keeps the reconnect-grace timer armed — see the
  // note on the platform-kill suite's afterEach.
  afterEach(() => {
    for (const m of received)
      if (m.type === 'start-run' && m.runId) closeRunChannel(String(m.runId))
    received.length = 0
  })

  // Other suites in this file share the server process and can be driving their
  // own tasks, so every assertion here is scoped to OUR taskId.
  const startRunFor = (id: string): Record<string, unknown> | undefined =>
    received.find((m) => m.type === 'start-run' && m.taskId === id)

  it('wedges a task whose flow the daemon never announced', async () => {
    await connect(['claude', 'codex'])
    const id = 'gate-unknown'
    await seed(id, { flow: 'example-flow' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    const raw = await waitForRaw(id, (r) => r.status === 'wedged')
    // It wedged with a named cause rather than running as something else. The
    // retry ask carries the cause alone: no agent ran, so nothing is written in
    // its voice.
    const items = raw.items as Record<string, unknown>[]
    expect(items.filter((i) => i.kind === 'message' && i.role === 'flow')).toEqual([])
    const ask = items.find((i) => i.kind === 'ask' && i.origin === 'retry')
    expect(ask?.prompt).toBe(
      "The connected daemon does not provide the 'example-flow' flow; available: claude, codex.",
    )
    // And crucially: nothing was dispatched for this task.
    expect(startRunFor(id)).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('dispatches an announced non-legacy flow with `flow` and no `agent`', async () => {
    await connect(['claude', 'codex', 'example-flow'])
    const id = 'gate-announced'
    await seed(id, { flow: 'example-flow', flowConfig: { dryRun: true } })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    await waitFor(() => !!startRunFor(id))
    const start = startRunFor(id)!
    expect(start.flow).toBe('example-flow')
    // No `agent`: an old daemon must not be able to read this as a claude run.
    expect(start.agent).toBeUndefined()
    expect(start.flowConfig).toEqual({ dryRun: true })
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('serves the project’s flows with the list, as announced now', async () => {
    clearAnnouncedFlows()
    const flows = async () =>
      ((await (await app.request(`/api/${slug}/tasks?view=summary`)).json()) as {
        flows: { name: string; capabilities: { grants: unknown } }[]
      }).flows
    expect(await flows()).toEqual([])

    await connect(['claude', 'codex', 'example-flow'])
    const announced = await flows()
    expect(announced.map((f) => f.name)).toEqual(['claude', 'codex', 'example-flow'])
    expect(announced.find((f) => f.name === 'claude')?.capabilities.grants).toEqual({
      task: false,
      project: false,
    })
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('dispatches a legacy task whose only provider field is agent when its flow is announced', async () => {
    await connect(['claude', 'codex'])
    const id = 'gate-legacy'
    await seed(id, { agent: 'codex' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    await waitFor(() => !!startRunFor(id))
    const start = startRunFor(id)!
    expect(start.flow).toBe('codex')
    expect(start.agent).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('wedges a legacy task when the daemon announced nothing', async () => {
    await connect([])
    const id = 'gate-legacy-noannounce'
    await seed(id, { agent: 'claude' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    const raw = await waitForRaw(id, (r) => r.status === 'wedged')
    const items = raw.items as Record<string, unknown>[]
    const ask = items.find((i) => i.kind === 'ask' && i.origin === 'retry')
    expect(ask?.prompt).toBe(
      "The connected daemon does not provide the 'claude' flow; available: (none).",
    )
    expect(startRunFor(id)).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)
})
