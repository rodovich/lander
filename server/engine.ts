// The task engine: hands turns to the daemon and folds their streams onto
// tasks, and wakes tasks for what they wait on — a time, awaited tasks landing,
// deferred messages, `--await` answers, managed children's results, and watches.
import { randomUUID } from 'node:crypto'
import { errorMessage } from '../shared/errorMessage'
import { sleep } from '../shared/sleep'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  applyUpdate,
  applyDone,
  turnCommitted,
  wedgeForRetry,
} from './apply'
import { applyStatePatch } from './flowstate'
import {
  daemonConnected,
  daemonServes,
  daemonSlugs,
  sendToDaemon,
  openRunChannel,
  closeRunChannel,
  requestResume,
  requestWatcherRun,
} from './daemon'
import { enabledWatchers, watcherRefusal } from './watchers'
import type { RevivedMarker, StartRunMessage, WatcherOutcome } from './protocol'
import { retainedProjection, withMutationLock } from './store'
import type { Project } from './projects'
import {
  taskFlow,
  recordStatusTransition,
  reviveRiding,
  turnAttachments,
  deliverQueuedBatch,
  applyDueMessages,
  attributedPrompt,
  wakeupNotification,
  INTERRUPTED_NOTIFICATION,
  queueEventPrompt,
  taskSessionId,
  setTaskSessionId,
  taskTurnContext,
  setTaskTurnContext,
  startRide,
  clearRunPointers,
  checkoutHints,
  closeRide,
  isSealedRun,
  openRide,
  checkoutReleasable,
  pushUserItem,
  pushEventItem,
  userItems,
  promptItems,
  eventItems,
  recordUndispatchedRide,
  scheduledRideOf,
  hasOwnScheduledRide,
  hasPendingTrigger,
  watchNotification,
  watchStateOf,
  saveWatchState,
  type Watch,
  asList,
} from './tasks'
import { taskKey } from './task-identity'
import { type Attachment } from './attachments'
import { withdrawOpenAsks, nextAskId } from './asks'
import { flowRegistry, isAnnouncedFlow } from './flows'
import { generateTitle } from './title'
import {
  answerNotice,
  childResults,
  wakeDue,
  type Family,
  type Notice,
} from './managed'
import type { Task } from './task-record'
import {
  LANDER_BIN_DIR,
  PROJECTS,
  PROJECT_BY_SLUG,
  WATCHERS_FILE,
  port,
} from './config'
import {
  discardPendingTaskMutations,
  mutateTask,
  mutateTaskInPools,
  queueTaskMutation,
  readTask,
  readTasks,
  writeTask,
} from './task-store'

async function setTitle(
  dataDir: string,
  id: string,
  title: string,
): Promise<void> {
  const file = path.join(dataDir, `${id}.json`)
  // Through mutateTask so the title write serializes with (and can't clobber)
  // the streaming reducer running on the opening turn.
  await mutateTask(file, (task) => {
    // Naming is settled either way, so the retry flag goes before the guard
    // below and not after it: the task has a name now, and a flag left set on
    // the rename path would re-name it on every later wakeup only for this same
    // guard to throw each result away.
    delete task.titlePending
    // A manual rename (which records a 'renamed' event) wins over a late-arriving
    // generated name — the user's choice stands. Guards the narrow window between
    // a rename and a generation that was already in flight.
    if (eventItems(task).some((e) => e.eventKind === 'renamed')) return
    task.title = title
    // This is the first generated name for a task created untitled: fill it into
    // the creation event (a launch, or a "scheduled" event for a deferred task)
    // rather than recording it as a rename.
    const created = eventItems(task).find(
      (e) => e.eventKind === 'launched' || e.eventKind === 'scheduled',
    )
    if (created && !created.title) created.title = title
  })
}

// Generate a name for a still-untitled task in the background and record it via
// setTitle. A failure needs no bookkeeping of its own: `titlePending` is written
// when the task is created and stays set until a name lands (setTitle) or the
// user supplies one, so the task's next wakeup retries (driveTask). Naming must
// never hold up a turn, so callers fire-and-forget this.
//
// One call per task at a time. The flag that drives the retries is set for the
// whole ~5s a naming call takes, and the opening turn starts a few milliseconds
// after creation fires the first call — so without this guard every fresh launch
// named itself twice and kept whichever result landed last (47 of the 74 tasks
// launched in the week after 8379fc9 carried a title their launch event never
// showed). The guard lives here, not at the retry sites, so the boot sweep and
// the wakeup can both stay simple "flagged? then name it" checks.
const namingInFlight = new Set<string>()

export async function ensureTitle(
  project: Project,
  id: string,
  source: string,
): Promise<void> {
  const key = taskKey(project.slug, id)
  if (namingInFlight.has(key)) return
  namingInFlight.add(key)
  try {
    const next = await generateTitle(project.path, source)
    if (next) await setTitle(project.dataDir, id, next)
  } finally {
    namingInFlight.delete(key)
  }
}

// Wait (up to timeoutMs) for a daemon serving this project's slug to be
// connected. Normally already true — dev launches the daemon with the server —
// so the common path returns immediately; the wait only matters at boot or right
// after a daemon restart. Returns whether one is serving by the deadline.
async function awaitDaemonServing(
  slug: string,
  timeoutMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!daemonServes(slug) && Date.now() < deadline) await sleep(200)
  return daemonServes(slug)
}

// Stop a turn out from under the agent (a task wedged, landed, or paced): ask
// the daemon to interrupt the run. It stops the child and, once it has exited,
// emits a clean done{interrupted:true}, which reduceRunWs folds in — finalizing
// whatever partial reply streamed without surfacing a crash. Then wait,
// briefly, for that fold to close the run's ride, so the caller answers with
// the task as it now stands: a paced task's only record of the pace is its
// closed ride. Best effort: a run that has already finished is a no-op on the
// daemon side, and an undelivered interrupt, an agent slower to stop than
// this wait, or a slow fold just answers with the ride still open.
export async function interruptRun(project: Project, id: string, runId: string): Promise<void> {
  if (!sendToDaemon({ type: 'interrupt', runId })) return
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const task = await readTask(project.dataDir, id)
    if (!task || openRide(task)?.id !== runId) return
    await sleep(50)
  }
}

// The flows a retry ask offers to relaunch a task in, besides its own.
function otherDriverFlows(slug: string, task: { flow?: string; agent?: string }): string[] {
  return flowRegistry(slug)
    .filter((f) => f.driver && f.name !== taskFlow(task))
    .map((f) => f.name)
}

// Run one agent turn on the host daemon and reduce its streamed updates onto the
// task. The server hands a provider-neutral run intent to the daemon over the WS
// (start-run); the daemon owns provider argv, the agent child, and the stream.
// Because the daemon outlives the server, a server restart mid-turn doesn't stop
// the agent — the fresh process reattaches over the WS and resumes from the
// persisted cursor (see driveTask / recoverQueues). The daemon reports the
// provider session on the first turn and resumes it after, keyed by the
// `sessionId` hint below.
// Marks "riding" and records the runId so a reattach can find it.
async function runTurn(
  project: Project,
  id: string,
  prompt: string,
  runId: string,
  attachments: Attachment[] = [],
  // The one-shot revival marker, handed in by the caller rather than read off the
  // task here: the drain that produced this turn already cleared it under its
  // lock (that's what makes it one-shot), so by now it is gone from the record.
  revived?: RevivedMarker,
): Promise<'done' | 'crashed'> {
  const file = path.join(project.dataDir, `${id}.json`)
  const task = await readTask(project.dataDir, id)
  if (!task) return 'crashed'

  // Wedge a turn that never reached an agent. Nothing was committed, so a retry
  // re-sends the prompt(s). No agent ran to say anything, so the ask's `prompt`
  // is the turn's only record and names the cause.
  const wedgeUndispatched = async (prompt: string): Promise<'crashed'> => {
    await mutateTask(file, (t) => {
      const at = new Date().toISOString()
      recordUndispatchedRide(t, at)
      wedgeForRetry(t, {
        committed: false,
        askId: nextAskId(t, Date.parse(at)),
        at,
        prompt,
        otherFlows: otherDriverFlows(project.slug, t),
      })
      t.updatedAt = at
    }).catch(() => {})
    return 'crashed'
  }

  const scheduledRide = scheduledRideOf(task)
  // The token the in-task `lander` CLI sends back to authenticate as this task.
  // Backfilled for tasks created before tokens existed.
  const token = task.token ?? randomUUID()
  const flow = taskFlow(task)
  const landerEnv = {
    PATH: `${LANDER_BIN_DIR}:${process.env.PATH ?? ''}`,
    // The base URL the daemon's agent (and the in-task CLI) use to reach this
    // server. Defaults to localhost; override with LANDER_PUBLIC_API when the
    // server is reached across a boundary (e.g. a container).
    LANDER_API:
      process.env.LANDER_PUBLIC_API?.trim() || `http://localhost:${port}`,
    LANDER_PROJECT: project.slug,
    LANDER_TASK: id,
    LANDER_TOKEN: token,
    ...(flow ? { LANDER_ASSIST_PROVIDER: flow } : {}),
  }

  // Wait briefly for a daemon serving this project to be connected (dev launches
  // it with the server, so it's normally already up); if none arrives, wedge the
  // turn rather than hang. A transient daemon outage is the expected cause.
  //
  // A daemon that is connected but doesn't serve this project's slug (a
  // path/slug mismatch between how the daemon was launched and how the task is
  // keyed) is otherwise indistinguishable from none at all, and the usual silent
  // culprit, so name the slug we wanted and the slugs the daemon serves.
  if (!(await awaitDaemonServing(project.slug)))
    return wedgeUndispatched(
      daemonConnected()
        ? `The connected daemon does not serve this project (slug '${project.slug}'); it serves: ${daemonSlugs().join(', ') || '(none)'}.`
        : 'No daemon is connected to run this task.',
    )

  // Checked AFTER awaitDaemonServing, so a reconnect blip can't wedge a task
  // that a moment later would have been fine — by the time we are here a daemon
  // has registered, and setAnnouncedFlows runs before the slug set that released
  // us. Failing here is a wedge with a named cause, never a silent run as some
  // other flow.
  if (!isAnnouncedFlow(flow))
    return wedgeUndispatched(
      `The connected daemon does not provide the '${flow}' flow; available: ` +
        `${flowRegistry(project.slug).map((f) => f.name).join(', ') || '(none)'}.`,
    )

  // Last, so a manager that ended during the waits above is seen.
  const ended = await endedManager(project, task)
  // Not wedgeForRetry: a retry or relaunch would meet this same check for as
  // long as the managing task stays ended.
  if (ended) {
    const reason =
      `This task can't take a turn: task ${ended.id}, which manages it, ` +
      `${ended.archived ? 'is archived' : 'has landed'}.`
    await mutateTask(file, (t) => {
      const at = new Date().toISOString()
      recordUndispatchedRide(t, at)
      recordStatusTransition(t, 'wedged', at, reason)
      t.status = 'wedged'
      t.updatedAt = at
    }).catch(() => {})
    return 'crashed'
  }

  // Mark riding and record the run before sending, so a crash between here and the
  // first update still leaves a resumable pointer (recoverQueues reattaches via
  // the persisted runId/runCursor). Don't bump updatedAt: the riding flip isn't a
  // turn boundary, and the triggering user message already set it.
  await mutateTask(file, (t) => {
    t.status = 'riding'
    if (!t.token) t.token = token
    t.runId = runId
    t.runCursor = 0
    // Open the ride for this run (id = runId), now that it's being handed to the
    // daemon. closeRide stamps its outcome when the run finishes; a crash/abandon
    // closes it interrupted (see reduceRunWs / driveTask).
    startRide(t, runId, new Date().toISOString())
    // A new turn supersedes any pending retry from the last failed one.
    delete t.retry
    withdrawOpenAsks(t, 'retry')
  })

  const start: StartRunMessage = {
    type: 'start-run',
    runId,
    taskId: id,
    flow,
    ...(task.flowConfig !== undefined ? { flowConfig: task.flowConfig } : {}),
    project: project.slug,
    // cwd hint — the daemon does the stat/fallback resolution locally.
    recordedCwd: task.cwd,
    ...(task.worktreeOf ? { worktreeOf: task.worktreeOf } : {}),
    // Present only on the turn an incoming message revived, so the daemon can
    // tell the resumed session which of its own last acts no longer holds — the
    // wedge/land it called, or the ride the message cleared.
    ...(revived ? { revived } : {}),
    ...(scheduledRide ? { scheduledRide } : {}),
    prompt,
    task: {
      allow: task.allow,
      watchers: await enabledWatchers(WATCHERS_FILE),
    },
    // The provider session to resume; absent on the first turn, so the daemon
    // reports one back (reduceRunWs persists it onto the task's thread state).
    sessionId: taskSessionId(task),
    // The context baseline rides only with a session to resume: a fresh session
    // (first turn, or post-relaunch) must always receive the full block.
    turnContext: taskSessionId(task) ? taskTurnContext(task) : undefined,
    // The flow's durable state rides in on start-run so ctx.state.get is a free
    // read, and its revision rides with it so the flow's state-patch producer
    // seeds its counter above applyStatePatch's dedupe guard — without that seed
    // every ride after the first would have its writes silently dropped. Both are
    // additive: the compiled adapters ignore them.
    flowState: task.flowState,
    flowStateRev: task.flowStateRev,
    // This turn's attachment refs; the daemon materializes them and builds the
    // prompt manifest. Omitted when the turn carries none.
    attachments: attachments.length ? attachments : undefined,
    env: landerEnv,
  }
  sendToDaemon(start)
  return reduceRunWs(project, id, runId)
}

// The retry-ask prompt for a platform kill: the daemon that
// held an in-flight run died and stayed gone past the reconnect grace, so it never
// settled its own done (unlike a user interrupt, which emits a clean interrupted
// done). The `crashed` handler names the cause here so the wedge reads as a
// platform kill to retry, not a silent interrupt or a generic assistant error.
// The prompt states what happened rather than asking ("— retry?"): the options
// below it are the question, and the prompt outlives them as the conversation's
// record of the kill once the ask is answered or withdrawn.
//
// Neither prompt blames a daemon *update*: an update drains (its riding turns
// finish on the old daemon), so it never reaches this path unless the drain
// itself fails. What does reach it is the daemon process going away. We tell the
// two ways we find out apart. On a reattach (`resume`) the server has just booted
// and no daemon claimed the run, so the daemon went down with it — the whole
// stack was restarted (an `npm run dev` restart kills the daemon and its
// children). Otherwise the server stayed up and watched the daemon drop and
// never come back.
const PLATFORM_KILL_PROMPT_RESTART =
  'This ride was killed when lander restarted while work was in flight.'
const PLATFORM_KILL_PROMPT_DAEMON_LOST =
  'This ride was killed when the daemon running it stopped while work was in flight.'

// Window for coalescing non-terminal streaming updates before rewriting the
// task file; short relative to the UI's 2s poll, and drained immediately by
// terminal events or concurrent task mutations.
const RUN_SAVE_COALESCE_MS = 500

// Drain the per-run channel the WS handler feeds (update/done/crashed) and fold
// each event onto the task with the applyUpdate/applyDone consumer. The daemon
// did the reduction and the cross-line usage accumulation, so an `update` maps
// straight onto applyUpdate (seq becomes the run cursor); `done` finalizes;
// `crashed` (the daemon stayed gone past the reconnect grace) wedges the task
// with a platform-kill retry ask. Returns 'done' on completion (success or
// assistant error) or 'crashed'. `resume` reattaches to a run already in flight (a server
// reload, or queue recovery): it seeds the cursor from disk and asks a connected
// daemon to replay from there — the daemon either replays its buffer or aborts a
// run it no longer holds.
async function reduceRunWs(
  project: Project,
  id: string,
  runId: string,
  { resume = false }: { resume?: boolean } = {},
): Promise<'done' | 'crashed'> {
  const file = path.join(project.dataDir, `${id}.json`)
  const channel = openRunChannel(runId)
  // The reset time from a rejecting rate_limit_event, carried onto applyDone's
  // retry. The daemon resends the sticky value on each update; we keep the latest.
  let rateLimitResetsAt: string | undefined
  // Only apply a seq past the last one we folded in — guards against a replayed
  // update from a resume-from. Seeded from the task's persisted run cursor so a
  // reattach resumes from exactly what's on disk; the channel mirrors it so the
  // connection manager knows where to tell the daemon to replay from.
  const seed = resume ? await readTask(project.dataDir, id) : null
  let lastSeq = seed?.runCursor ?? -1
  channel.lastSeq = lastSeq
  // If a daemon is already connected when we reattach, ask it to replay now (the
  // race where the channel opens after the daemon connected); if it connects
  // later, the connection handler resumes us. Both are seq-deduped below.
  if (resume) requestResume(runId)
  const queueRun = (fn: (t: Task) => void) =>
    queueTaskMutation(file, fn, RUN_SAVE_COALESCE_MS)
  // A write to the provider thread, which a relaunch may have sealed out from
  // under this run (see sealForRelaunch).
  const queueThread = (fn: (t: Task) => void) =>
    queueRun((t) => {
      if (!isSealedRun(t, runId)) fn(t)
    })
  try {
    while (true) {
      const ev = await channel.next()
      if (ev.kind === 'crashed') {
        await mutateTask(file, (t) => {
          const at = new Date().toISOString()
          const ride = openRide(t)
          if (ride) {
            const rideItems = (t.items ?? []).filter((it) => it.rideId === ride.id)
            // A platform kill — the daemon died mid-turn and never came back, so it
            // could not settle its own done — needs the user's attention just like
            // an assistant error. Wedge with a retry ask that names the cause —
            // unless a self-wedge/land the agent set stands, or a relaunch sealed
            // this run and queued what comes next, exactly as applyDone guards.
            if (t.status === 'riding' && !isSealedRun(t, runId))
              wedgeForRetry(t, {
                committed: turnCommitted(ride, rideItems),
                askId: nextAskId(t, Date.parse(at)),
                at,
                prompt: resume
                  ? PLATFORM_KILL_PROMPT_RESTART
                  : PLATFORM_KILL_PROMPT_DAEMON_LOST,
                otherFlows: otherDriverFlows(project.slug, t),
              })
            t.updatedAt = at
          }
          // The run was abandoned (the daemon stayed gone past the grace) — close
          // its open ride as an error (a platform kill, not a user interrupt),
          // paired with clearRunPointers below.
          closeRide(t, 'error', at)
          clearRunPointers(t)
        }).catch(() => {})
        return 'crashed'
      }
      if (ev.kind === 'session') {
        // The daemon reported (or re-announced) this task's provider session id.
        // Persist it once so every later turn resumes the same session. Idempotent:
        // a replayed announcement after a reconnect finds it already set.
        queueThread((t) => {
          if (!taskSessionId(t)) setTaskSessionId(t, ev.msg.sessionId)
        })
        continue
      }
      if (ev.kind === 'checkout') {
        // A replay comes ahead of the replayed done, whose report, if it has
        // one, then wins.
        queueRun((t) => {
          t.checkout = ev.msg.checkout
        })
        continue
      }
      if (ev.kind === 'waiting') {
        await mutateTask(file, (t) => {
          const ride = openRide(t)
          if (ride?.id !== runId) return
          if (ev.msg.waiting) ride.waiting = true
          else delete ride.waiting
        }).catch(() => {})
        continue
      }
      if (ev.kind === 'turn-context') {
        // The daemon appended a fresh dynamic context block to this turn's
        // prompt; record it as the baseline the next turn's block is compared
        // against. Idempotent: a resume-from replay re-sends the same block.
        queueThread((t) => setTaskTurnContext(t, ev.msg.context))
        continue
      }
      if (ev.kind === 'state-patch') {
        // The rev guard makes a replay idempotent within one session. A seal
        // clears the rev it compares against, so it is queueThread that keeps a
        // sealed run's patches out.
        queueThread((t) => applyStatePatch(t, ev.msg.ops, ev.msg.rev))
        continue
      }
      if (ev.kind === 'update') {
        const u = ev.msg
        if (u.seq <= lastSeq) continue
        lastSeq = u.seq
        channel.lastSeq = u.seq
        // The daemon owns usage refresh (it has its own rate-limit trigger); we
        // only keep the reset time to carry onto applyDone's retry stash.
        if (u.rateLimitResetsAt) rateLimitResetsAt = u.rateLimitResetsAt
        queueRun((t) => {
          applyUpdate(t, { ...u, cursor: u.seq })
        })
      }
      if (ev.kind === 'done') {
        const at = new Date().toISOString()
        await mutateTask(file, (t) => {
          applyDone(t, ev.msg, {
            rateLimitResetsAt,
            at,
            askId: nextAskId(t, Date.parse(at)),
            otherFlows: otherDriverFlows(project.slug, t),
          })
          // Only a done that reports its checkout says anything about it; a
          // crash or a pre-spawn failure leaves the last report standing. A
          // daemon from before `files` reports only the branch, which the
          // header can't show without the rest.
          if (ev.msg.checkout?.files) t.checkout = ev.msg.checkout
        }).catch(() => {})
        // Tell the daemon it can drop this run's replay buffer.
        sendToDaemon({ type: 'ack', runId })
        return 'done'
      }
    }
  } finally {
    discardPendingTaskMutations(file)
    closeRunChannel(runId)
  }
}

// Tasks with an agent run (and its queue drain) in flight, keyed by project+id.
// Guards against spawning a second concurrent process on the same session: a
// follow-up that arrives while this is set is appended to the task's `queued`
// array and picked up by the active drainer instead.
const running = new Set<string>()

export function claimTaskRun(project: Project, id: string): boolean {
  const key = taskKey(project.slug, id)
  if (running.has(key)) return false
  running.add(key)
  touchApp(project.slug, id, 'ride')
  return true
}

// A run is being dispatched or is live. `running` covers the moment before the
// daemon connection hands back a runId.
export function hasLiveRun(slug: string, id: string, task: Task): boolean {
  return running.has(taskKey(slug, id)) || !!task.runId || !!openRide(task)
}

function inFlight(slug: string, id: string, task: Task): boolean {
  return hasLiveRun(slug, id, task) || !!task.queued?.length
}

// Drive a task's turns to completion: run the given opening turn, then drain
// any messages queued onto the task while it ran — the whole queue joins into
// one turn (see the batch note below) — until the queue empties. Only one
// drainer runs per task at a time. The task is served as "paced" once the queue
// is empty, unless the agent set its own status mid-run (e.g. `lander wedge` to
// ask for input, or `lander land`), which we must not clobber — though a message
// queued during that turn still revives the task to run.
async function driveTask(project: Project, id: string): Promise<void> {
  if (!claimTaskRun(project, id)) return
  return driveClaimedTask(project, id)
}

export async function driveClaimedTask(project: Project, id: string): Promise<void> {
  const key = taskKey(project.slug, id)
  const file = path.join(project.dataDir, `${id}.json`)
  let continueDriving = false
  try {
    // Reattach first: if a previous turn's run is still tracked (its runner
    // outlived a server restart, or finished while we were down), finish
    // reducing it before starting anything queued. Whether each turn starts a
    // fresh session or resumes is the daemon's call from task.sessionId, so
    // nothing here needs to track it.
    const existing = await readTask(project.dataDir, id)
    if (existing?.runId) {
      await reduceRunWs(project, id, existing.runId, { resume: true })
    }
    // Retry a name that failed to generate at creation (or on a prior wakeup).
    // Every wakeup flows through here — a user follow-up and a scheduled/awaited
    // launch alike — so this is where a transient naming failure gets another
    // shot, named (as the first attempt would have been) from the opening
    // message. Fire-and-forget so it never holds up the turn; ensureTitle no-ops
    // once the user has named the task themselves, and while the creation-time
    // call is still running — the opening turn arrives here inside that window.
    if (existing?.titlePending) {
      const opening = userItems(existing)[0]?.text
      if (opening) void ensureTitle(project, id, opening).catch(() => {})
    }
    while (true) {
      // Drain the whole queue at once, not one prompt per turn: several
      // follow-ups that piled up while the previous turn ran are sent together
      // as a single turn (joined into one prompt) rather than one turn each.
      // They stay distinct user messages on the task — only the turn count
      // collapses — so the UI still shows them as separate messages under one
      // reply. The loop repeats because more can arrive while this batch runs;
      // those become the next batched turn.
      // Mint the run id here, at queue-drain time, so the ride id is in hand to
      // stamp the batch's user items with `deliveredIn` (making the batching
      // visible). runTurn opens the ride under this id when it hands off the run.
      const runId = randomUUID()
      let batch: string[] = []
      let atts: Attachment[] = []
      let revived: RevivedMarker | undefined
      const children = await readManagedFamily(project, id)
      await mutateTask(file, (t) => {
        if (t.queued && t.queued.length) {
          // A message queued during a turn that ended wedged or landed still gets
          // its turn, so the drain records the crossing out of the wedge or land.
          const at = new Date().toISOString()
          recordStatusTransition(t, 'riding', at)
          t.status = 'riding'
          queueChildResults(t, children, at)
          batch = t.queued
          // Gather the attachments off the trailing user items this batch is made
          // of, under the same lock, so the run carries exactly this turn's files.
          atts = turnAttachments(t, batch.length)
          // Stamp deliveredIn on this batch's user items and move the freshly-
          // delivered ones to the tail so array order becomes delivery order — a
          // mid-ride follow-up otherwise renders before the reply it was delivered
          // after (buildTimeline trusts array order). See deliverQueuedBatch.
          deliverQueuedBatch(t, batch.length, runId)
          delete t.queued
        }
        // Take the one-shot revival marker with the batch, under the same lock
        // that drains it and after the crossing above stamps it: it then rides
        // with exactly the turn the reviving message produced and cannot leak
        // into the next one. Cleared even when the drain finds nothing to send —
        // a marker with no turn left to ride is stale, not pending.
        revived = t.revived
        delete t.revived
      }).catch(() => {})
      if (!batch.length) break
      await runTurn(project, id, batch.join('\n\n'), runId, atts, revived)
    }
  } finally {
    // Under the status collapse there's no riding→paced demotion to do — a
    // closed ride *is* the demotion (publicTask serves `paced` when no ride is
    // open). We only tidy a stray open ride: if no run is tracked yet one is still
    // open (a run abandoned without a paired close), stamp it interrupted so it
    // doesn't linger as a live ride. A runId here belongs to a *newer* drainer
    // that re-rode after we left the running set, so leave its ride alone.
    await withMutationLock(key, async () => {
      const task = await readTask(project.dataDir, id)
      if (!task) {
        running.delete(key)
        return
      }
      if (!task.runId) closeRide(task, 'interrupted', new Date().toISOString())
      continueDriving = !!task.queued?.length
      if (!continueDriving) running.delete(key)
      await writeTask(file, task)
    }).catch(() => {
      running.delete(key)
    })
  }
  if (continueDriving) void driveClaimedTask(project, id)
  // A task that landed itself mid-turn kept its checkout for the rest of that
  // turn; this is where it lets go.
  else void releaseCheckoutIfAtRest(project.slug, id)
}

// The claim is taken inside the mutation's lock, so a drainer finishing
// concurrently either sees the new queue or leaves the claim free.
export async function mutateThenDrive(
  project: Project,
  id: string,
  fn: (task: Task) => boolean,
): Promise<boolean> {
  let drive = false
  let claimed = false
  await mutateTask(
    path.join(project.dataDir, `${id}.json`),
    (t) => {
      drive = fn(t)
    },
    () => {
      if (drive) claimed = claimTaskRun(project, id)
    },
  )
  if (claimed) void driveClaimedTask(project, id)
  return drive
}

// Tell the daemon a task is done with its checkout, once nothing can still
// need it: landed, archived, or managed by a task that has ended (see
// checkoutReleasable); no drainer; no run or open ride — archive's
// own test for a live run, which also holds across a server restart before
// recovery reclaims the task.
//
// Called wherever one of those conditions can come true: a status write that
// lands, an archive, a drainer exiting. Sent for every project — the daemon
// owns whether there is a worktree to remove.
export async function releaseCheckoutIfAtRest(slug: string, id: string): Promise<void> {
  const project = PROJECT_BY_SLUG.get(slug)
  if (!project) return
  try {
    if (running.has(taskKey(slug, id))) return
    const live = await readTask(project.dataDir, id)
    const task = live ?? (await readTask(project.archiveDir, id))
    if (!task) return
    const managerEnded = !!(await endedManager(project, task))
    const done = checkoutReleasable(task, { archived: !live, managerEnded })
    if (task.worktreeOf) {
      // Sent before the owner's release below, which the daemon then holds
      // until this task's processes have stopped.
      if (done && !running.has(taskKey(slug, id)))
        sendToDaemon({
          type: 'release-checkout',
          project: slug,
          taskId: id,
          worktreeOf: task.worktreeOf,
        })
      // Its turn ending may be what the owner was waiting on.
      return await releaseCheckoutIfAtRest(slug, task.worktreeOf)
    }
    if (!done) return
    const sharing = (await readTasks(project.dataDir)).filter((t) => t.worktreeOf === id)
    // After the last await, so a turn that started meanwhile still holds it.
    // A sharing task's queued messages don't hold it: runTurn won't run them
    // while a task managing it has ended.
    if (
      running.has(taskKey(slug, id)) ||
      sharing.some((t) => hasLiveRun(slug, t.id, t))
    )
      return
    sendToDaemon({ type: 'release-checkout', project: slug, taskId: id })
  } catch (e) {
    console.warn(`release-checkout for ${slug}/${id} failed:`, errorMessage(e))
  }
}

export function touchApp(project: string, taskId: string, reason: 'activity' | 'ride'): void {
  sendToDaemon({ type: 'app-touch', project, taskId, reason })
}

export async function recordCleanupFailure(slug: string, id: string, error: string): Promise<void> {
  const project = PROJECT_BY_SLUG.get(slug)
  if (!project) return
  try {
    await mutateTaskInPools(project, id, (t) => {
      pushEventItem(t, { eventKind: 'cleanup-failed', reason: error }, new Date().toISOString())
    })
  } catch (e) {
    console.warn(`could not record the failed cleanup for ${slug}/${id}:`, errorMessage(e))
  }
}

type LaunchTrigger =
  | { kind: 'time' }
  | { kind: 'await'; landed: string[] }
  | { kind: 'manual' }
  // A watch's watcher fired. `armedAt` names the arm that was run, so a watch
  // re-armed or cleared since is not fired by its predecessor's result.
  | { kind: 'watch'; armedAt: string; message: string; state: unknown }

// Launch a deferred (scheduled) task now: clear its scheduledFor, record the
// "launched" event, mark it riding, and drive its queued opening message.
// Drives "start" if it never established a session, "resume" otherwise. A no-op
// (returns false) if the task isn't actually scheduled or is already running —
// so the scheduler sweep and a manual launch racing on the same task can't
// double-launch it or push two "launched" events.
// `trigger` is what fired: the sweep's time or await arm (naming the awaited
// tasks whose landing fired it), or the human's Launch button.
export async function launchTask(
  project: Project,
  id: string,
  trigger: LaunchTrigger,
): Promise<boolean> {
  const landed = trigger.kind === 'await' ? trigger.landed : undefined
  return mutateThenDrive(project, id, (t) => {
    // Launch on the trigger that fired; the scheduler only calls us once one has.
    // A time or await clears both of those, so the OR fallback doesn't re-fire
    // the task after it's running.
    if (running.has(taskKey(project.slug, id))) return false
    const fire = trigger.kind === 'watch' ? trigger : undefined
    const watch = fire ? t.watch : undefined
    if (fire) {
      if (!watch || watch.armedAt !== fire.armedAt || t.status === 'wedged') return false
    } else if (!t.scheduledFor && !t.waitingFor) return false
    // Read before the deletes and the status change below erase what it reads.
    const prompted = hasOwnScheduledRide(t)
    // The caller resolved `landed` outside this lock, so the arm being cleared
    // here is only known to be the one it measured if the two still match; a
    // task that re-armed in between would otherwise be told a condition nobody
    // checked was met. Necessarily above the deletes that erase what it reads.
    const awaited = t.waitingFor ?? []
    const fired =
      !!landed?.length &&
      landed.length === awaited.length &&
      landed.every((w) => awaited.includes(w))
    // A time or await firing leaves a watch armed: the two coexist only when a
    // session-limit retry was scheduled on a watching task, and the watch should
    // outlast that retry as it outlasts a message.
    if (fire && watch) {
      saveWatchState(t, watch, fire.state)
      delete t.watch
    } else {
      delete t.scheduledFor
      delete t.waitingFor
    }
    const at = new Date().toISOString()
    // A task that scheduled a session-limit retry stayed wedged until now (see
    // the /retry handler), so record the un-wedge a hair ahead of the launch —
    // it surfaces in the timeline before the queued recovery prompt that the
    // wakeup is about to drive. A no-op for a merely-waiting scheduled task.
    reviveRiding(t, at)
    // The human's Launch button fired no trigger: it is the human telling the task
    // to proceed, in their own voice.
    if (prompted && trigger.kind !== 'manual') {
      const { text, from } =
        fire && watch
          ? watchNotification(watch, fire.message)
          : wakeupNotification(at, fired ? landed : undefined)
      const event = pushEventItem(t, { eventKind: 'notified', title: t.title }, at)
      queueEventPrompt(t, event, text, at, from)
    } else {
      pushEventItem(t, { eventKind: 'launched', title: t.title }, at)
      if (prompted) {
        pushUserItem(t, 'go ahead', at)
        ;(t.queued ??= []).push('go ahead')
      }
    }
    return true
  }).catch(() => false)
}

// Deliver a task's now-due scheduled messages (from `lander send --date/--wait`):
// append each as a user message, queue it, and drive the task — the same path an
// immediate send takes. Not-yet-due messages stay put. Skipped while the task is
// itself awaiting a future scheduled launch, so a queued message can't wake a
// deferred task ahead of its time; it'll be delivered once the task launches.
async function deliverScheduledMessages(
  project: Project,
  id: string,
  now: number,
): Promise<void> {
  // A message fires on its time and/or its await condition, whichever comes
  // first. Reading the awaited tasks' statuses is async, so resolve them up
  // front into a map and let the in-mutation due-check stay synchronous; a
  // missing awaited task counts as landed (it can no longer land).
  const seed = await readTask(project.dataDir, id)
  const landed = new Map<string, boolean>()
  for (const m of seed?.scheduledMessages ?? [])
    for (const w of m.waitFor ?? [])
      if (!landed.has(w)) {
        const t = await readTask(project.dataDir, w)
        landed.set(w, !t || t.status === 'landed')
      }
  const isDue = (m: { deliverAt?: string; waitFor?: string[] }) =>
    (m.deliverAt != null && Date.parse(m.deliverAt) <= now) ||
    ((m.waitFor?.length ?? 0) > 0 && m.waitFor!.every((w) => landed.get(w)))

  await mutateThenDrive(project, id, (t) => {
    // A message waits for a launch that has not happened yet, or a wedged task's
    // deferred recovery — not for a ride the task scheduled for itself.
    if (!hasOwnScheduledRide(t)) {
      if (t.scheduledFor && Date.parse(t.scheduledFor) > now) return false
      if (t.waitingFor?.length) return false
    }
    const pending = t.scheduledMessages ?? []
    const due = pending.filter(isDue)
    if (!due.length) return false
    const rest = pending.filter((m) => !isDue(m))
    if (rest.length) t.scheduledMessages = rest
    else delete t.scheduledMessages
    const at = new Date().toISOString()
    reviveRiding(t, at)
    // Append (and queue) the due messages. If any is a relaunch, applyDueMessages
    // seals the session and records the divider before appending, so the
    // delivering turn mints a fresh assistant session — the deferred analog of
    // the immediate /relaunch endpoint.
    applyDueMessages(t, due, at)
    return true
  }).catch(() => {})
}

// Deliver a task's fired `--await`s: wake each task that asked with lander's
// notice of the turn that fired it. Clears `pendingNotify` whatever the outcome — a notification is
// a courtesy, and one that cannot be delivered (target landed, archived, or gone)
// must not be retried on every sweep for the life of the instance.
//
// Lander is the sender, as for managed children's results, so the notice can
// say how to read a reply too long to include without putting words in the
// answering task's mouth.
async function deliverNotification(
  project: Project,
  notifierId: string,
): Promise<void> {
  // Clear the fired notifications FIRST and unconditionally. The alternative —
  // clearing after a successful delivery — turns a target that is merely gone
  // into a permanent per-sweep write, and leaves a crash between the two writes
  // able to wake a task twice. Read under the same lock that clears them, so one
  // appended after the sweep's read is delivered rather than lost.
  const deliveries: { to: string; notice: Notice; answer?: ManagedAnswer }[] = []
  await mutateTask(path.join(project.dataDir, `${notifierId}.json`), (t) => {
    for (const pending of asList(t.pendingNotify)) {
      const ride = pending.rideId
        ? t.rides?.find((r) => r.id === pending.rideId)
        : t.rides?.at(-1)
      if (!ride) continue
      deliveries.push({
        to: pending.to,
        ...(t.managed && t.spawnedBy === pending.to
          ? { answer: managedAnswer(t, pending.at) }
          : {}),
        notice: answerNotice(pending.to, t, ride),
      })
    }
    delete t.pendingNotify
  }).catch(() => {})
  for (const { to, notice, answer } of deliveries)
    if (to !== notifierId) await wakeNotified(project, to, notice, answer)
}

type ManagedAnswer = { child: string; endedAt: string; previousEndedAt: string }

function managedAnswer(child: Task, endedAt: string): ManagedAnswer {
  const earlier = (child.rides ?? []).filter((r) => r.endedAt && r.endedAt < endedAt)
  return { child: child.id, endedAt, previousEndedAt: earlier.at(-1)?.endedAt ?? '' }
}

// Each project's managed children by parent, and the tasks with a `send --await`
// answer on the way, as of the last sweep. A turn that starts between sweeps can
// miss a new child, or all of them just after a restart; what it missed stays
// unread, for a later turn or wake. That turn's "Still working" list can also
// be out of date by whatever changed since the sweep.
const lastSweptFamilies = new Map<
  string,
  { edges: Map<string, string[]>; awaitingAnswer: Set<string> }
>()

async function readManagedFamily(project: Project, parent: string): Promise<Family | undefined> {
  const swept = lastSweptFamilies.get(project.slug)
  if (!swept?.edges.get(parent)?.length) return undefined
  return readFamily(project, parent, swept.edges, swept.awaitingAnswer)
}

export function markChildrenSeen(t: Task, seen: Record<string, string>): void {
  for (const [child, at] of Object.entries(seen))
    if (at > (t.childrenSeen?.[child] ?? '')) (t.childrenSeen ??= {})[child] = at
}

function queueChildResults(t: Task, family: Family | undefined, at: string): boolean {
  const results =
    family && childResults(t.id, { ...family, tasks: new Map(family.tasks).set(t.id, t) })
  if (!results) return false
  const event = pushEventItem(t, { eventKind: 'notified', title: t.title }, at)
  queueEventPrompt(t, event, results.text, at, { lander: 'children' }, results.attachments)
  markChildrenSeen(t, results.seen)
  return true
}

async function readFamily(
  project: Project,
  parent: string,
  edges: Map<string, string[]>,
  awaitingAnswer: Set<string>,
): Promise<Family> {
  const tasks = new Map<string, Task>()
  const pending = [parent]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const task = await readTask(project.dataDir, id)
    if (!task) continue
    tasks.set(id, task)
    pending.push(...(edges.get(id) ?? []))
  }
  return familyOf(project, tasks, edges, awaitingAnswer)
}

function familyOf(
  project: Project,
  tasks: Map<string, Task>,
  edges: Map<string, string[]>,
  awaitingAnswer: Set<string>,
): Family {
  return {
    tasks,
    childrenOf: (id) => edges.get(id) ?? [],
    driving: (id) => running.has(taskKey(project.slug, id)),
    awaitingAnswer,
  }
}

function noteFamily(
  project: Project,
  id: string,
  task: Task,
  edges: Map<string, string[]>,
  awaitingAnswer: Set<string>,
): void {
  if (task.managed && task.spawnedBy) {
    const children = edges.get(task.spawnedBy)
    if (children) children.push(id)
    else edges.set(task.spawnedBy, [id])
  }
  collectAwaitingAnswer(task, inFlight(project.slug, id, task), awaitingAnswer)
}

// Every active task's managed family, read now rather than from the sweep's
// last pass, so a child launched since then counts.
export async function readProjectFamily(project: Project): Promise<Family> {
  const tasks = new Map<string, Task>()
  const edges = new Map<string, string[]>()
  const awaitingAnswer = new Set<string>()
  for (const task of await readTasks(project.dataDir)) {
    tasks.set(task.id, task)
    noteFamily(project, task.id, task, edges, awaitingAnswer)
  }
  return familyOf(project, tasks, edges, awaitingAnswer)
}

const readManagers = retainedProjection((record) => {
  const task = record as Pick<Task, 'managed' | 'spawnedBy'>
  return task.managed ? task.spawnedBy : undefined
})

// The managed tasks in one pool under this task, directly or through the tasks
// between them.
export async function managedDescendants(dir: string, id: string): Promise<string[]> {
  const childrenOf = new Map<string, string[]>()
  for (const { id: child, value: manager } of await readManagers(dir))
    if (manager) childrenOf.set(manager, [...(childrenOf.get(manager) ?? []), child])
  const found = new Set<string>()
  const pending = [...(childrenOf.get(id) ?? [])]
  for (let child = pending.pop(); child !== undefined; child = pending.pop()) {
    if (found.has(child)) continue
    found.add(child)
    pending.push(...(childrenOf.get(child) ?? []))
  }
  return [...found]
}

// Tasks with an archive under way. Each counts as archived from its start, so a
// task it manages that is still due a turn is wedged rather than started.
export const archiving = new Set<string>()

// The landed or archived task that manages this one, directly or through the
// tasks between them. Undefined while every manager up the chain is active.
async function endedManager(
  project: Project,
  task: Pick<Task, 'managed' | 'spawnedBy'>,
): Promise<{ id: string; archived: boolean } | undefined> {
  const seen = new Set<string>()
  for (let t = task; t.managed && t.spawnedBy && !seen.has(t.spawnedBy); ) {
    const id = t.spawnedBy
    seen.add(id)
    if (archiving.has(taskKey(project.slug, id))) return { id, archived: true }
    const live = await readTask(project.dataDir, id)
    if (!live)
      return (await readTask(project.archiveDir, id)) ? { id, archived: true } : undefined
    if (live.status === 'landed') return { id, archived: false }
    t = live
  }
  return undefined
}

// A task's managed tasks, and theirs, end with it: their runs stop and their
// worktrees are released, and runTurn wedges any turn one of them would take
// later. Their statuses stay as they were.
export async function endManagedTasks(project: Project, id: string): Promise<void> {
  try {
    for (const child of await managedDescendants(project.dataDir, id)) {
      const runId = (await readTask(project.dataDir, child))?.runId
      if (runId) await interruptRun(project, child, runId)
      void releaseCheckoutIfAtRest(project.slug, child)
    }
  } catch (e) {
    console.warn(`ending the managed tasks of ${project.slug}/${id} failed:`, errorMessage(e))
  }
}

async function deliverChildResults(
  project: Project,
  parent: string,
  edges: Map<string, string[]>,
  awaitingAnswer: Set<string>,
  now: number,
): Promise<void> {
  const family = await readFamily(project, parent, edges, awaitingAnswer)
  if (!wakeDue(parent, family, now)) return
  // Its own work has ended, so the turn would only be stopped.
  if (await endedManager(project, family.tasks.get(parent) as Task)) return
  await mutateThenDrive(project, parent, (t) => {
    if (t.status !== 'riding' || t.runId || openRide(t) || t.queued?.length) return false
    const at = new Date().toISOString()
    if (!queueChildResults(t, family, at)) return false
    t.updatedAt = at
    return true
  }).catch(() => {})
}

// The tasks whose `send --await` to this task has an answer on the way. A deferred
// send doesn't count, any more than a child's own scheduled ride does.
function collectAwaitingAnswer(task: Task, active: boolean, waiting: Set<string>): void {
  for (const pending of asList(task.pendingNotify)) waiting.add(pending.to)
  if (active) for (const to of asList(task.notify)) waiting.add(to)
  for (const item of userItems(task))
    if (item.notify && !item.deliveredIn && item.from && 'task' in item.from)
      waiting.add(item.from.task)
}

async function wakeNotified(
  project: Project,
  to: string,
  notice: Notice,
  answer?: ManagedAnswer,
): Promise<void> {
  const target = await readTask(project.dataDir, to)
  // A landed target is deliberately not revived. Landing is terminal and the
  // launcher landing before its child spoke means it stopped caring; reviving it
  // to read a courtesy note is the "resurrect a finished task to report it has
  // nothing to do" failure that landing-disarms-wakeups exists to prevent.
  if (!target || target.status === 'landed') return
  // Nor is one whose manager has ended, whose turn would only be wedged.
  if (await endedManager(project, target)) return

  await mutateThenDrive(project, to, (t) => {
    if (t.status === 'landed') return false
    const seen = answer ? (t.childrenSeen?.[answer.child] ?? '') : ''
    // The parent has read this answer, or been delivered it, in the meantime.
    if (answer && seen >= answer.endedAt) return false
    const at = new Date().toISOString()
    // Treated as a message from another task (POST /messages carries the
    // reasoning). A notified task has always run, so only its time can go.
    if (!hasOwnScheduledRide(t)) delete t.scheduledFor
    reviveRiding(t, at)
    const event = pushEventItem(t, { eventKind: 'notified', title: t.title }, at)
    queueEventPrompt(t, event, notice.text, at, { lander: 'answer' }, notice.attachments)
    // Seen is a high-water mark, so an unread earlier ride holds it back, and
    // this answer is repeated when that ride is delivered.
    if (answer && seen >= answer.previousEndedAt)
      markChildrenSeen(t, { [answer.child]: answer.endedAt })
    return true
  }).catch(() => {})
}

// Scan every project for scheduled tasks whose launch time has arrived and run
// them, and deliver any due scheduled messages. Best-effort: a periodic sweep
// (and one on boot) acts as soon as each is due, or right away if its time
// already passed while the server was down. launchTask guards against launching
// one twice.
// Set while a sweep is in flight. The sweep is `setInterval`-driven with no
// coupling to its own completion, so a slow pass already overlapped the next one
// — and this increment puts more work beneath it.
//
// Cleared in a `finally`, and that is not decoration: the sweep has no internal
// try/catch around `awaitSatisfied`/`launchTask`, so a latched flag would kill
// scheduled-message delivery, deferred launches and every `lander ride` wakeup
// for the whole instance until a restart. The guard is against a HANG; a
// rejection needs no guard, since with no `unhandledRejection` handler the
// process dies and api-watch.mjs brings it back.
let sweeping = false
let sweepStartedAt = 0
// Past this, a sweep is assumed wedged rather than slow and the guard is
// released. Without it the guard can become the outage it prevents: the
// `finally` only runs when the promise settles, so a sweep hung on a wedged
// `awaitSatisfied` or an unresponsive filesystem would latch the flag and stop
// scheduled-message delivery, deferred launches and every `lander ride` wakeup
// instance-wide until a restart. Before the guard existed a hung sweep only
// delayed itself.
const SWEEP_STUCK_MS = 5 * 60_000

// Exported for the same reason recoverQueues is: driving one pass over a seeded
// data dir is the only way a test can observe what a fired wakeup does.
export async function launchScheduled(): Promise<void> {
  if (sweeping) {
    if (Date.now() - sweepStartedAt < SWEEP_STUCK_MS) return
    console.warn(
      `scheduler sweep has been running for ${Math.round(
        (Date.now() - sweepStartedAt) / 1000,
      )}s; starting another rather than stalling every scheduled ride`,
    )
  }
  sweeping = true
  sweepStartedAt = Date.now()
  try {
    await sweepOnce()
  } finally {
    sweeping = false
  }
}

async function sweepOnce(): Promise<void> {
  const now = Date.now()
  for (const project of PROJECTS) {
    let names: string[]
    try {
      names = await readdir(project.dataDir)
    } catch {
      continue
    }
    const edges = new Map<string, string[]>()
    const awaitingAnswer = new Set<string>()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      let task: Task
      try {
        task = JSON.parse(
          await readFile(path.join(project.dataDir, name), 'utf8'),
        ) as Task
      } catch {
        continue
      }
      noteFamily(project, id, task, edges, awaitingAnswer)
      // Deliver due scheduled messages first — independent of the task's own
      // scheduled launch, and even while it's running (delivery just enqueues).
      // Let deliverScheduledMessages decide due-ness (it weighs time and await
      // triggers); just gate on there being anything pending.
      if (task.scheduledMessages?.length)
        await deliverScheduledMessages(project, id, now)
      if (hasLiveRun(project.slug, id, task))
        touchApp(project.slug, task.worktreeOf ?? id, 'ride')
      // Then launch a deferred task whose trigger has fired.
      if (running.has(taskKey(project.slug, id))) continue
      // BELOW the `running` guard, unlike the two above it, and that placement
      // is the whole correctness argument. A ride closing `done` is the end of a
      // TURN, not of the work: a task with follow-ups still queued closes one
      // ride and immediately rides again, and `running` holds it for that whole
      // chain. Delivering above the guard would wake the launcher between two
      // turns of a drain it never saw start. Here, the notification waits until
      // the child is genuinely waiting.
      if (task.pendingNotify) await deliverNotification(project, id)
      const timeDue =
        task.scheduledFor != null && Date.parse(task.scheduledFor) <= now
      const awaitDue =
        (task.waitingFor?.length ?? 0) > 0 &&
        (await awaitSatisfied(project, task.waitingFor!))
      // Both arms can come due in the same sweep, and the await one wins the
      // wording: a landing is the specific fact, and the timer coming due
      // alongside it doesn't make that less true.
      if (timeDue || awaitDue)
        await launchTask(
          project,
          id,
          awaitDue
            ? { kind: 'await', landed: task.waitingFor! }
            : { kind: 'time' },
        )
      // Below the `running` guard like the notification above, and for the same
      // reason: a fire can only be delivered to a task that is waiting. Not
      // awaited, since a watcher may take its whole budget.
      else if (
        task.watch &&
        task.status !== 'wedged' &&
        Date.parse(task.watch.lastRunAt) + WATCH_INTERVAL_MS <= now &&
        !watchesInFlight.has(taskKey(project.slug, id))
      )
        void runWatch(project, id, task, task.watch)
    }
    // After the whole pass, since what it delivered changes who has settled.
    lastSweptFamilies.set(project.slug, { edges, awaitingAnswer })
    for (const parent of edges.keys())
      await deliverChildResults(project, parent, edges, awaitingAnswer, now)
  }
}

// How often a watch's watcher runs, the watcher's own budget, and how long the
// server waits for its answer — longer than the budget, so the daemon's timeout
// answer is the one that arrives.
const WATCH_INTERVAL_MS = 5 * 60_000
const WATCHER_BUDGET_MS = 20_000
const WATCHER_WAIT_MS = 30_000
// About an hour of runs at WATCH_INTERVAL_MS.
const WATCH_MAX_FAILURES = 12

const watchesInFlight = new Set<string>()

export function watcherRunRequest(
  project: Project,
  id: string,
  task: Task,
  watch: Pick<Watch, 'watcher' | 'args'>,
) {
  return requestWatcherRun({
    project: project.slug,
    ...checkoutHints(id, task),
    watcher: watch.watcher,
    args: watch.args,
    prevState: watchStateOf(task, watch),
    timeoutMs: WATCHER_BUDGET_MS,
    waitMs: WATCHER_WAIT_MS,
  })
}

// Run one due watch and apply what its watcher said. A result is applied only to
// the arm it was run for, and only while the task is neither running nor wedged;
// otherwise it is dropped without saving its state, so the next run sees the
// same change.
async function runWatch(
  project: Project,
  id: string,
  task: Task,
  watch: Watch,
): Promise<void> {
  const key = taskKey(project.slug, id)
  watchesInFlight.add(key)
  try {
    // The switch is consulted on every run, not only when arming, so switching a
    // watcher off stops the watches already armed on it. A watcher no daemon has
    // announced is skipped rather than refused: a daemon handoff clears the list.
    const refusal = await watcherRefusal(WATCHERS_FILE, watch.watcher)
    if (refusal?.reason === 'unknown') return
    let outcome: WatcherOutcome
    if (refusal) outcome = { kind: 'error', error: refusal.message, permanent: true }
    else {
      const res = await watcherRunRequest(project, id, task, watch)
      // No daemon to ask is an outage of the whole instance, not of this watcher.
      if (!res.ok && res.status === 503) return
      outcome = res.outcome ?? {
        kind: 'error',
        error: res.error ?? 'watcher failed',
        permanent: false,
      }
    }
    if (outcome.kind === 'fired') {
      await launchTask(project, id, {
        kind: 'watch',
        armedAt: watch.armedAt,
        message: outcome.message,
        state: outcome.state,
      })
      return
    }
    await mutateTask(path.join(project.dataDir, `${id}.json`), (t) => {
      if (t.watch?.armedAt !== watch.armedAt) return
      if (running.has(key) || t.status === 'wedged') return
      const at = new Date().toISOString()
      t.watch.lastRunAt = at
      if (outcome.kind === 'quiet') {
        saveWatchState(t, watch, outcome.state)
        delete t.watch.failures
        return
      }
      t.watch.failures = (t.watch.failures ?? 0) + 1
      if (!outcome.permanent && t.watch.failures < WATCH_MAX_FAILURES) return
      delete t.watch
      recordStatusTransition(t, 'wedged', at, `watcher ${watch.watcher} failed: ${outcome.error}`)
      t.status = 'wedged'
      t.updatedAt = at
    }).catch(() => {})
  } finally {
    watchesInFlight.delete(key)
  }
}

// True once every awaited task has landed. A missing one (archived/deleted)
// counts as satisfied so a vanished dependency can't strand the waiter forever.
async function awaitSatisfied(
  project: Project,
  ids: string[],
): Promise<boolean> {
  for (const id of ids) {
    const t = await readTask(project.dataDir, id)
    if (t && t.status !== 'landed') return false
  }
  return true
}

// On boot, recover tasks the previous process left mid-flight so they aren't
// stranded. Nothing in this fresh process is driving them yet (the in-memory
// `running` set is empty), so a task can be left in one of these states:
//
//   - a run still in flight: it carries a runId. The daemon (which outlived the
//     server) may still hold the run, or it may have finished while we were down —
//     either way driveTask reattaches and finishes reducing it, uninterrupted.
//     Only if the daemon dropped the run past its reconnect grace was it truly
//     interrupted; that falls through to the replay handling below.
//   - queued messages that never got drained — resume and drain them.
//   - interrupted mid-run with no recoverable run: left "riding" with an empty
//     queue, because driveTask removes the whole queue *before* running the turn,
//     so a restart mid-turn loses the queued entries and the status is never
//     reset. These would otherwise sit "riding" with a stale `pending` message
//     forever.
//
// For the interrupted cases we clear stale `pending` flags and, if nothing is
// queued, re-supply a prompt so driveTask has a turn to run: a "Resumed at …"
// nudge (an interruption is no condition to name, so it reads as the moment, as
// a fired timer does) for one that already replied, or — for one whose
// opening run died before any reply — the original opening message replayed (no
// session exists yet, so it starts fresh). A task with no assistant turn yet
// never established its session — start it; otherwise resume.
export async function recoverQueues(): Promise<void> {
  // Naming that a restart cut short, retried one at a time and off the boot
  // path: the naming child dies with the process that spawned it, and a restart
  // is exactly the event that leaves several tasks flagged at once — so they
  // queue behind each other rather than arriving as a herd of model calls while
  // the server is still coming up.
  let naming: Promise<unknown> = Promise.resolve()
  for (const project of PROJECTS) {
    let names: string[]
    try {
      names = await readdir(project.dataDir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      const file = path.join(project.dataDir, name)
      // Revive on read so the interrupted-detection below works uniformly over the
      // v2 item log regardless of the file's on-disk shape (the boot sweep converts
      // the rest of the backlog separately).
      const task = await readTask(project.dataDir, id)
      if (!task) continue
      // Ahead of every skip below, because a task that never rides again still
      // shows up in the list and still needs a name: the wakeup retry
      // (driveTask) only reaches a task that gets another turn, which a deferred
      // one has not had yet and a task the user simply stopped replying to never
      // gets. This sweep is the only retry those two ever see.
      if (task.titlePending) {
        const opening = userItems(task)[0]?.text
        if (opening)
          naming = naming.then(() => ensureTitle(project, id, opening)).catch(() => {})
      }
      // A tracked run: hand it to driveTask, whose reattach asks the daemon to
      // replay from the persisted cursor (or aborts it if the daemon is gone past
      // the grace). The daemon, having outlived our restart, still holds the run
      // and its buffer. Ahead of the trigger skip below: a live run is never
      // waiting for a trigger, whatever the task has scheduled.
      if (task.runId) {
        void driveTask(project, id)
        continue
      }
      // A landed task at rest with a queue is, in practice, one landed while a
      // trigger held that queue back: the landed crossing deletes the trigger but
      // not the queue, and a message that reaches a landed task un-lands it.
      // Driving it would run the deferred launch or retry that landing cancelled.
      if (task.status === 'landed') continue
      // A task whose trigger holds back queued work waits for it — launchScheduled
      // owns both kinds, not the queue recovery (a deferred launch carries a
      // queued opening message, a wedged task its deferred retry, which is
      // exactly what would otherwise draw the sweep in). The await arm matters as
      // much as the time arm: a task awaiting a sibling sits with a full queue for
      // as long as that sibling runs, so any restart in that window would launch it
      // early — and, because this path never clears `waitingFor`, launchScheduled
      // would later fire again and push a spurious resume prompt into a task that
      // had already run. A ride a task scheduled for itself holds nothing back, so
      // a turn another task woke it for is recovered like any other.
      if (
        hasPendingTrigger(task) &&
        !hasOwnScheduledRide(task)
      )
        continue
      const everRan = (task.rides?.length ?? 0) > 0

      const hasQueue = !!(task.queued && task.queued.length)
      // A turn interrupted by the previous process dying, with nothing driving it
      // now. Under the status collapse an idle (paced) task is stored `riding`
      // too, so "riding" no longer means "mid-run" — the real signal is unfinished
      // work with no live run: a still-open ride, or a trailing user item that
      // never got its reply (its queue was drained before the crash). A tracked run
      // (runId) and landed tasks were handled above.
      const lastItem = task.items[task.items.length - 1]
      // A hook's nudge counts as a trailing prompt exactly as a user message
      // does: it was queued, and the queue may have drained before the ride
      // opened. Without it a nudge lost to a restart is never recovered — and
      // this server restarts on every `server/**` edit.
      const trailingPrompt =
        lastItem?.kind === 'message' &&
        (lastItem.role === 'user' || lastItem.role === 'hook')
      const interrupted =
        task.status === 'riding' &&
        !hasQueue &&
        (!!openRide(task) || trailingPrompt)
      if (!hasQueue && !interrupted) continue
      await mutateTask(file, (t) => {
        // Close any ride the dead process left open (the v2 analog of clearing a
        // stale pending flag) so the task doesn't read as live.
        if (openRide(t)) closeRide(t, 'interrupted', new Date().toISOString())
        if (interrupted) {
          if (everRan) {
            const at = new Date().toISOString()
            const { text, from } = INTERRUPTED_NOTIFICATION
            const event = pushEventItem(t, { eventKind: 'notified', title: t.title }, at)
            queueEventPrompt(t, event, text, at, from)
            t.updatedAt = at
          } else {
            // The opening run died before any reply. Replay the original opening
            // prompt (the last user item) without adding a duplicate display item;
            // driveTask runs it as a fresh turn (no sessionId persisted yet, so the
            // daemon mints one).
            // The trailing PROMPT, not the trailing user message: a task whose
            // opening run died can have a hook's nudge as its last prompt, and
            // re-queueing the user message before it would re-run work the task
            // already did while dropping the nudge entirely.
            const opening = promptItems(t).at(-1)
            if (opening) (t.queued ??= []).push(attributedPrompt(opening))
          }
        }
      }).catch(() => {})
      void driveTask(project, id)
    }
  }
}
