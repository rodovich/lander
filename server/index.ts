import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { serve } from '@hono/node-server'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  readdir,
  readFile,
  writeFile,
  mkdir,
  rename,
  stat,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyUpdate,
  applyDone,
  turnCommitted,
  wedgeForRetry,
} from './apply'
import { applyStatePatch } from './flowstate'
import {
  attachDaemonServer,
  closeDaemonConnections,
  daemonConnected,
  daemonServes,
  daemonSlugs,
  sendToDaemon,
  openRunChannel,
  closeRunChannel,
  requestResume,
  requestProjectGrant,
  requestWatcherRun,
  requestAppStatus,
  requestAppAction,
  requestAppLog,
} from './daemon'
import {
  announcedWatchers,
  enabledWatchers,
  readWatchersStore,
  setWatcherEnabled,
  watcherRefusal,
} from './watchers'
import type {
  CheckoutReport,
  HookSelector,
  RevivedMarker,
  StartRunMessage,
  TelemetryItem,
  WatcherOutcome,
} from './protocol'
import {
  newestFirst,
  readTaskEntries,
  retainedProjection,
  readTask as readTaskStore,
  writeTask as writeTaskStore,
  mutateTask as mutateTaskStore,
  observeWrites,
  withMutationLock,
} from './store'
import { parseProjects, type Project } from './projects'
import { conversationText } from '../shared/conversationText'
import {
  publicTask,
  taskSummary,
  taskFlow,
  recordStatusTransition,
  recordAttachmentOnMessage,
  migrateArtifactsToAttachments,
  hasArtifactRecords,
  migrateSeenAt,
  needsSeenAtMigration,
  turnAttachments,
  deliverQueuedBatch,
  applyRelaunch,
  applyRetryRecovery,
  relaunchBrief,
  applyDueMessages,
  attributedPrompt,
  wakeupNotification,
  INTERRUPTED_NOTIFICATION,
  queueEventPrompt,
  taskSessionId,
  setTaskSessionId,
  taskTurnContext,
  setTaskTurnContext,
  armScheduledRelaunch,
  startRide,
  clearRunPointers,
  closeRide,
  isSealedRun,
  openRide,
  checkoutReleasable,
  pushUserItem,
  pushFlowItem,
  pushEventItem,
  userItems,
  promptItems,
  eventItems,
  recordUndispatchedRide,
  recordRideEnded,
  lastFlowItem,
  rideAttachments,
  scheduledRideOf,
  hasOwnScheduledRide,
  hasPendingTrigger,
  clearPendingTriggers,
  watchNotification,
  watchStateOf,
  saveWatchState,
  type Watch,
  clearScheduledTime,
  asList,
  type NotifyArming,
  type PendingNotifies,
  type ScheduledMessage,
  type RepeatSpec,
  type Ride,
  type Item,
  pushHookMessageItem,
  acceptHookAction,
  dropHookAction,
  hookActionTaken,
  freshHookFire,
  type PendingHook,
  type HookAction,
  type TaskActionInput,
} from './tasks'
import { actionText, recordTaskAction } from './task-actions'
import { TASK_ID, taskKey } from './task-identity'
import { TaskLinkIndex, etagMatches } from './task-links'
import { searchTasks } from './task-search'
import {
  conversationIndex,
  type ConversationIndex,
  type TaskSearch,
} from '../shared/conversationSearch'
import {
  saveAttachment,
  readAttachmentMeta,
  readAttachmentBytes,
  sanitizeName,
  isAttachmentId,
  AttachmentTooLargeError,
  MAX_ATTACHMENT_BYTES,
  MAX_TASK_OUTPUT_BYTES,
  type Attachment,
} from './attachments'
import {
  createAsk,
  wireAsk,
  answerAsk,
  answerDelivery,
  chosenOption,
  withdrawOpenAsks,
  validateAskForm,
  askItems,
  nextAskId,
  relaunchRetryOf,
  type Ask,
  type AskForm,
} from './asks'
import { flowCaps, flowRegistry, isAnnouncedFlow } from './flows'
import {
  approveHookPairs,
  effectiveApprovals,
  isSafeTrustRoot,
  pairKey,
  readHooksStore,
  resolveProjectHooks,
  revokeHookPairs,
  selectorsFor,
  setTrustRoot,
  taskCheckout,
  checkoutHints,
} from './hooks'
import { readHookCredential, hookCredentialFor, HookRefusal } from './hook-runs'
import { dispatchPendingHooks, hookDispatchInFlightFor } from './hook-dispatch'
import { TITLE_MAX_CHARS, generateTitle } from './title'
import { createSlowLog, fileWriter } from './slow-log'
import { readStats } from './stats'
import { createComposedStore, type ComposedMessage } from './composed'
import {
  answerNotice,
  childResults,
  unsettledChildren,
  wakeDue,
  type Family,
  type FamilyTask,
  type Notice,
} from './managed'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LANDER_BIN_DIR = path.join(ROOT, 'bin')

// Everything this installation persists — per-project task dirs, the UI token —
// lives under here. ./data in the checkout normally; LANDER_DATA_ROOT moves it,
// which is how the test suite keeps its scratch project out of the developer's
// live data dir (the suite recursively deletes its own root at teardown, and an
// interrupted run would otherwise strand a task dir inside the repo).
const DATA_ROOT = process.env.LANDER_DATA_ROOT
  ? path.resolve(process.env.LANDER_DATA_ROOT)
  : path.join(ROOT, 'data')

const PROJECTS = parseProjects(DATA_ROOT, process.env, process.cwd())
// Which bundled watchers the user has switched on (see watchers.ts).
const WATCHERS_FILE = path.join(DATA_ROOT, 'watchers.json')
const PROJECT_BY_SLUG = new Map<string, Project>(
  PROJECTS.map((p) => [p.slug, p]),
)
// Daemon split: runs are driven by the host
// daemon over a WebSocket — the server holds task state, drives the queue, and
// serves the API/UI, but never spawns a process, touches a pid, or parses
// stream-json. The daemon authenticates its WS upgrade with DAEMON_TOKEN.
const DAEMON_TOKEN =
  process.env.LANDER_DAEMON_TOKEN?.trim() ||
  process.env.LANDER_UI_TOKEN?.trim() ||
  ''

// A task's id: a short, URL-safe nanoid-style token, distinct from the provider
// session id (see Task.sessionId). Chars are drawn from
// a 64-symbol alphabet, so `& 63` over random bytes is uniform. Tasks refer to
// each other by this id; it's the filename, the URL segment, the LANDER_TASK env,
// and the x-lander-task header.
const ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
function newTaskId(): string {
  const bytes = randomBytes(10)
  let id = ''
  for (let i = 0; i < bytes.length; i++) id += ID_ALPHABET[bytes[i] & 63]
  return id
}

// Validates a task id arriving from an untrusted source (URL segment, header,
// await list) before it's used to build a filesystem path. Matches both the
// nanoid alphabet above and the uuids that legacy tasks are still keyed by; the
// length bound and the closed character class (no `/` or `.`) keep it path-safe.
type Task = {
  // The task's own id (a short nanoid; legacy tasks carry the uuid they were
  // keyed by — backfilled from the filename, see backfillIds). Always equals the
  // task's filename stem.
  id: string
  agent?: string
  // The driver flow for this task. Absent on every task created before step 4,
  // which is why taskFlow() is a permanent union-read over both fields rather
  // than a migration: nothing rewrites pre-flip tasks, so the fallback is
  // load-bearing forever (the precedent sessionId/turnContext set in step 1).
  flow?: string
  // Opaque per-task configuration handed to the flow as ctx.task.flowConfig and
  // echoed on start-run. The server stores and forwards it and never interprets
  // it; it validates shape (a JSON object) and size only.
  flowConfig?: Record<string, unknown>
  // The provider session id backing this task's turns, reported by the daemon on
  // the first turn and persisted by the server (see SessionMessage /
  // reduceRunWs). Passed to the daemon each turn so it can resume the same
  // provider session. Decoupled from `id` so a task can later run multiple or
  // fresh sessions. Absent until the first turn reports one.
  sessionId?: string
  title: string
  status: string
  // ONE-SHOT marker: what an incoming message changed out from under this task —
  // the notable status it was pulled out of (stamped by recordStatusTransition,
  // the funnel every revival route crosses) and/or a ride wakeup the message
  // cleared (stamped by the /messages endpoint, since riding↔paced isn't a
  // crossing that funnel sees). It exists because the revived session's own last
  // act was `lander wedge`/`lander land`/`lander ride` and nothing else in the
  // next turn contradicts that memory. runTurn forwards it on start-run and the
  // daemon renders it as a one-sentence prompt block; the queue drain that
  // launches that run clears it under the same lock (see driveTask), so it rides
  // exactly the one turn it belongs to.
  revived?: RevivedMarker
  createdAt: string
  // Drives the sidebar sort order. Bumped only on meaningful turn boundaries —
  // when a user message is sent, when the assistant begins its reply, when the
  // agent finishes, and on a status or rename event — never on the per-chunk
  // streaming churn in between. Falls back to createdAt for tasks saved before
  // this field existed.
  updatedAt: string
  // The read marker: the ISO timestamp the viewer has read the conversation up
  // through, which the client compares each timeline entry against (see
  // src/readMarker.ts). Set to creation time on a new task, advanced
  // monotonically by /seen as the viewer reads, set back by /unread, and
  // migrated at boot from the `seenAt` it replaced (see migrateSeenAt).
  readThrough?: string
  // The replaced marker, present only until the boot migration drops it.
  seenAt?: string
  // The id of the task that spawned this one (`lander launch`), or absent
  // for tasks a human started from the UI. Records provenance — the same
  // relationship the opening message's `from` names — on the task, where the
  // server can check it: it gates `lander land <id>`, which lets a task
  // wind down only the tasks it launched, not arbitrary ones. Absent on tasks
  // saved before this field existed (treated as "no known spawner").
  spawnedBy?: string
  spawnedByProject?: string
  // Set when the spawner said it will manage this task rather than leave it to
  // the user, which delivers this task's results to the spawner (managed.ts).
  managed?: true
  // The task whose worktree this managed task works in: its spawner, or the
  // task whose worktree its spawner shares, unless it was launched with
  // `--worktree`. The daemon decides whether the project has worktrees at all.
  worktreeOf?: string
  // For a task with managed children: the end time of the latest ride of each
  // child that this task has read or been delivered, by child id.
  childrenSeen?: Record<string, string>
  // The hook that caused this task to exist, and the fire it acted on. Carried
  // ALONGSIDE spawnedBy rather than instead of it: they answer different
  // questions, and a hook-launched task has no spawning task at all — which is
  // why no task can `lander land` it.
  //
  // Its job is the exemption: dispatch skips a hook whose path matches, so the
  // work a hook caused never wakes that hook again. Inherited by anything this
  // task spawns, so the whole chain is exempt rather than only its head.
  hookOrigin?: {
    path: string
    name: string
    fireId: string
    target: string
    projectSlug?: string
  }
  // Per-task secret minted at creation and injected into the agent's process as
  // LANDER_TOKEN. The `lander` CLI sends it back as the X-Lander-Token header so
  // the server can authenticate which task made a request — used to cap the
  // permissions a task may grant to one it spawns to its own. Never returned
  // over HTTP (see publicTask), so one task can't read another's token. Absent
  // on tasks saved before this field existed; backfilled on the next run.
  token?: string
  // Task-scoped permission rules recorded by `/allow` (for flows with
  // `grants.task`) and forwarded to the daemon on `start-run`.
  allow?: string[]
  // The unified item log (v2 storage): messages, tool calls, lifecycle events, and
  // asks, in one flat ordered array (see docs/conversation-model.md). Replaces the
  // old parallel messages[]/events[]/asks[], and is what publicTask serves.
  items: Item[]
  // Rides: one record per run (agent turn) this task has driven, opened when the
  // run is handed to the daemon and closed when it finishes. `endedAt`-less ⇒ the
  // ride is open (the task is actively riding). Absent on tasks that predate rides.
  rides?: Ride[]
  // Storage format stamp; every record carries `2` (rides + items). Kept as the
  // marker a future format change would key its migration off — the v1 reader that
  // used to fill it in on read is gone, the backlog having been converted.
  shape?: number
  // Follow-up prompts sent while a run was in flight, awaiting their turn.
  // Persisted so they survive a server restart; drained by driveTask when the
  // current run finishes — the whole queue joins into one turn (see driveTask).
  // Absent on tasks saved before this field existed — treat undefined as empty.
  queued?: string[]
  // Messages addressed to this task with a deferred delivery, sent by another
  // task via `lander send --date/--time/--after`. Each fires when its trigger is
  // met — a time (`deliverAt`) and/or a condition (`waitFor`, ids that must all
  // land), whichever comes first when both are set. The scheduler then appends
  // it as a user message, queues it, and drives the task, exactly as an immediate
  // send would, then drops it. The text already carries its sender backlink.
  // Absent when none are pending.
  // `relaunch` marks a `lander relaunch --date/--time/--after` deferral: on
  // delivery the scheduler seals task.sessionId and records a 'relaunched' event
  // before appending this message, so the delivering turn mints a fresh assistant
  // session — the deferred analog of the immediate /relaunch endpoint. The seal
  // happens at the trigger, not at call time, so the old session stays live until
  // then. `repeat` rides a `--interval` relaunch and re-arms the next occurrence
  // on each delivery. See ScheduledMessage in tasks.ts.
  scheduledMessages?: ScheduledMessage[]
  // ISO timestamp a scheduled task is set to launch. Set at creation via
  // `--date`/`--time`, or later via `lander ride` to re-sleep a running task;
  // the task waits until the scheduler reaches this time, which clears the
  // field, records a "launched" event, and drives the queue (a deferred new
  // task's opening message, or the resume prompt for a rested one, which reads
  // as the moment for this arm — see resumePrompt). May coexist with
  // `waitingFor`, in which case whichever fires first launches the task. Also
  // dropped by landing (recordStatusTransition), which leaves nothing for a
  // timer to come back to, and by some of the messages that wake the task early
  // (see the /messages handler). Absent on un-scheduled tasks.
  scheduledFor?: string
  // Task ids this task is waiting on (`lander launch/ride --after`). The scheduler
  // launches the task once every one has reached terminal "landed" — a missing
  // id (archived/deleted) counts as satisfied so a vanished dependency can't
  // strand the waiter. Coexists with `scheduledFor` as an OR fallback. Cleared
  // on launch, alongside scheduledFor, and on landing — but NOT by a message
  // that wakes the task early, since a dependency on siblings outlives that.
  // Absent when not awaiting.
  waitingFor?: string[]
  // A watch the task armed (`lander ride --watch`), and every watch's saved
  // watcher state. Landing deletes both; a message that wakes the task early
  // leaves the watch, as it leaves an await.
  watch?: Watch
  watchState?: Record<string, unknown>
  // The tasks to wake once, when THIS task next finishes a turn cleanly: any
  // task whose `lander send --await` this task has read (deliverQueuedBatch). Each names
  // the task that asked, so a notification is always "tell the task that asked
  // me", never an arbitrary target a caller could point at a stranger. Consumed
  // by applyDone, which moves it to `pendingNotify`; absent when nobody waits.
  //
  // This is the counterpart to `waitingFor`, not a replacement: an await resumes
  // the waiter when a CONDITION holds and is satisfied only by landing, while a
  // notify tells the asker this task has spoken and leaves it to decide. A
  // notify that arrives mid-job costs one turn; an await that fires mid-job
  // resumes the waiter on unfinished work for good.
  notify?: NotifyArming
  // Fired notifications waiting for the sweep to deliver them. Recorded under
  // the notifying task's mutation lock and delivered outside it, exactly as
  // `pendingHooks` is.
  pendingNotify?: PendingNotifies
  // Transient flag set when a task is read from the project's archive dir, so
  // the UI can mark archived rows and offer "Restore" instead of "Archive". Not
  // persisted: a task's location on disk (archived/ vs tasks/) is the source of
  // truth, and archiving moves the file rather than setting a field.
  archived?: boolean
  // The id of the run the daemon is streaming onto this task, and the seq of the
  // last update folded in (the run cursor). Set when a turn is handed to the
  // daemon, cleared when the run is fully reduced. Because the daemon outlives
  // this server and holds the run's replay buffer, these let a fresh process
  // reattach to a still-live run and resume reducing from the last applied seq.
  // Internal — stripped from the public task (see publicTask). Absent when no
  // run is in flight.
  runId?: string
  runCursor?: number
  // The in-flight run a relaunch sealed the session out from under (see
  // sealForRelaunch). Cleared with runId. Internal, like runId.
  sealedRunId?: string
  // Set when a run wedged on an assistant error (a non-zero exit that wasn't a
  // deliberate interrupt — see applyDone), cleared when the task next starts a
  // turn. Drives the UI's retry affordance below a wedged conversation, and
  // tells a retry how to recover. `committed` is our proxy for whether the
  // failed turn's prompt(s) actually reached the provider session: true if the
  // run had begun streaming a reply (so the agent had accepted and recorded the
  // user turn), false if it errored before any output. A retry nudges the session
  // to continue when committed (re-sending would duplicate the user turn) and
  // re-sends the un-received `prompts` when not. `resetsAt` is set only
  // when the wedge was a session-limit rejection (from the run's
  // `rate_limit_event`): the ISO time the limit lifts, at which point a retry
  // schedules a wakeup for then instead of firing immediately into the same wall.
  // Absent on a task wedged any other way (e.g. the agent's own `lander wedge`),
  // so no button shows there.
  retry?: { committed: boolean; prompts: string[]; resetsAt?: string }
  // Set when the background title generation at creation failed (the haiku call
  // errored or returned nothing), so the task is still showing its placeholder
  // name. driveTask retries naming on the task's next wakeup — a user follow-up
  // or a scheduled/awaited launch — and clears this once naming succeeds. Any
  // manual rename clears it too, so a later retry never overrides the user's
  // chosen name. Absent on tasks that were named on the first try.
  titlePending?: boolean
  // The dynamic per-turn context block (git snapshot, live permission grants —
  // see the adapter's buildTurnContext) most recently delivered to this task's
  // provider session, as the daemon announced it (turn-context message). Kept
  // separate from the user messages so the UI never renders it; its job is to be
  // the baseline the daemon compares the next turn's freshly built block
  // against, appending (and re-announcing) only on change. Cleared alongside
  // sessionId by sealForRelaunch — a fresh session must get the full block
  // again. Absent for providers without a context builder (Codex) and on tasks
  // saved before this field existed.
  turnContext?: string
  // ── Task hooks ────────────────────────────────────────────────────────────
  // Fires the trigger funnel recorded and the dispatcher has not finished — one
  // per status crossing and per ride end, capped at MAX_PENDING_HOOKS. Cleared
  // only when every hook declared for a fire has reported, so an interrupted
  // dispatch is retried; the fire id is what makes that retry safe. Absent on a
  // task that has never crossed anything, which is every task before this
  // existed.
  pendingHooks?: PendingHook[]
  // The counter behind the fire id. Persisted so it cannot restart and mint an
  // id that collides with one a pruned action record still refers to.
  hookFireSeq?: number
  // When a human last touched this task, which is what resets the bound on the
  // actions a hook may take against it. Stamped by every UI-principal route, not
  // just `/messages`: a human who only answers asks and un-wedges from the kebab
  // is contacting the task just as unmanufacturably.
  hookActionsResetAt?: string
  // The actions lander accepted on a hook's behalf against this task. Both the
  // runaway bound and the retry dedupe read it — they are the same record, since
  // a counter keyed by (hook, target) is a set of accepted actions with its size
  // taken. Server-internal: stripped from publicTask, because without the reset
  // stamp beside it the list cannot answer the only question it exists for.
  hookActions?: HookAction[]
  // The working directory the previous turn ended in, recorded by the Stop hook
  // (`lander record-cwd`). runTurn passes it to the daemon as a hint: a flow may
  // resume there (Codex does), and Claude's manual-cd note compares against it.
  // Absent until the first turn completes.
  cwd?: string
  // The worktree the daemon manages for this task (`worktrees: true` in the
  // lander config), as the last run that reported it left it. Absent on tasks
  // that never ran in one. Shown, never read back: the daemon derives the
  // worktree's location from the project and task id.
  checkout?: CheckoutReport
  // The flow's opaque durable state, folded here from `state-patch` batches by
  // applyStatePatch. Convention (flow-inversion.md §Durable state): it records the
  // flow's decisions, identities, and user-visible progress — the PR number, the
  // CI run id, the approved message text, the phase — while bulk/derivable data
  // goes to scratch or an attachment. The server never interprets it; it rides back
  // out to the flow on start-run (StartRunMessage.flowState) and is cleared on
  // relaunch (sealForRelaunch). Stripped from the public task (publicTask).
  // Absent until a flow first writes it — no producer exists in step 1.
  flowState?: Record<string, unknown>
  // The revision counter applyStatePatch stamps, incremented once per applied
  // `state-patch` op batch. Used to dedupe an idempotent replay of buffered
  // patches on resume-from once a producer exists. Absent until the first write.
  flowStateRev?: number
}

// Bind the generic task store (server/store.ts) to the concrete Task type, so
// the rest of the server keeps the same typed call sites.
const isListable = (id: string, record: Task) =>
  TASK_ID.test(id) && (record.id === undefined || record.id === id)
const readTasks = async (dataDir: string) =>
  (await readTaskEntries<Task>(dataDir))
    .filter(({ id, record }) => isListable(id, record))
    .map(({ id, record }) => ({ ...record, id }))
const readListed = retainedProjection((record, id) => {
  const task = record as Task
  if (!isListable(id, task)) return null
  return { summary: taskSummary({ ...task, id }), index: conversationIndex(task) }
})
const readTask = (dataDir: string, id: string) => readTaskStore<Task>(dataDir, id)
const writeTask = (file: string, task: Task) => writeTaskStore(file, task)
const taskLocation = (file: string) => {
  const dir = path.dirname(file)
  const project = PROJECTS.find((p) => dir === p.dataDir || dir === p.archiveDir)
  return project ? { project, id: path.basename(file, '.json') } : null
}
const mutateTask = (
  file: string,
  fn: (task: Task) => void,
  afterCommit?: (task: Task) => void,
) => {
  const loc = taskLocation(file)
  if (!loc) return Promise.reject(new Error(`not a task file in any project: ${file}`))
  return mutateTaskStore(file, fn, {
    key: taskKey(loc.project.slug, loc.id),
    ...(afterCommit ? { afterCommit } : {}),
  })
}

async function mutateTaskInPools(
  project: Project,
  id: string,
  fn: (task: Task) => void,
): Promise<Task | null> {
  return withMutationLock(taskKey(project.slug, id), async () => {
    const active = await readTask(project.dataDir, id)
    const archived = await readTask(project.archiveDir, id)
    if (active && archived)
      throw new Error(`task exists in both active and archive pools: ${id}`)
    const task = active ?? archived
    if (!task) return null
    fn(task)
    await writeTask(
      path.join(active ? project.dataDir : project.archiveDir, `${id}.json`),
      task,
    )
    return { ...task, ...(archived ? { archived: true } : {}) }
  })
}

const taskLinkIndex = new TaskLinkIndex(PROJECTS)
observeWrites((file, value) => taskLinkIndex.observeWrite(file, value))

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
// What a title over the limit is refused with, on creation and on rename alike.
const titleTooLong = `a title may be at most ${TITLE_MAX_CHARS} characters`
async function ensureTitle(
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
async function interruptRun(project: Project, id: string, runId: string): Promise<void> {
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
  let task: Task
  try {
    task = JSON.parse(await readFile(file, 'utf8')) as Task
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    await mutateTask(file, (t) => {
      recordUndispatchedRide(
        t,
        new Date().toISOString(),
        `error running assistant: ${message}`,
      )
    }).catch(() => {})
    return 'crashed'
  }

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
      recordStatusTransition(t, 'wedged', at, 'system', undefined, reason)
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
    // The idle watchdog window, sent on every run and the only operative one.
    // It has to clear the Claude CLI's default 600s foreground-Bash cap: at the
    // cap the CLI moves the command to the background rather than killing it.
    // That auto-background re-arms this window — so the window bounds the
    // largest single SILENT gap, never a command's total duration. Above that
    // floor the value is a policy call: how long silence from a source the cap
    // doesn't cover — a stalled model or API call, a quiet MCP server, an agent
    // blocked polling a backgrounded task, a CLI waiting out a background
    // command after its result — may run before the ride is killed.
    idleTimeoutMs: 15 * 60_000,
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
  // A write to the provider thread, which a relaunch may have sealed out from
  // under this run (see sealForRelaunch).
  const mutateThread = (fn: (t: Task) => void) =>
    mutateTask(file, (t) => {
      if (!isSealedRun(t, runId)) fn(t)
    }).catch(() => {})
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
          //
          // The fire is recorded from the ride captured above, and only if there
          // was one: `closeRide` no-ops without an open ride, so an unguarded
          // record here would emit a fire naming a ride that some other path
          // closed for another reason at another time — which a supervision body
          // would then try to cut a segment from.
          recordRideEnded(t, ride, 'error', at)
          closeRide(t, 'error', at)
          clearRunPointers(t)
        }).catch(() => {})
        return 'crashed'
      }
      if (ev.kind === 'session') {
        // The daemon reported (or re-announced) this task's provider session id.
        // Persist it once so every later turn resumes the same session. Idempotent:
        // a replayed announcement after a reconnect finds it already set.
        await mutateThread((t) => {
          if (!taskSessionId(t)) setTaskSessionId(t, ev.msg.sessionId)
        })
        continue
      }
      if (ev.kind === 'checkout') {
        // A replay comes ahead of the replayed done, whose report, if it has
        // one, then wins.
        await mutateTask(file, (t) => {
          t.checkout = ev.msg.checkout
        }).catch(() => {})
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
        await mutateThread((t) => setTaskTurnContext(t, ev.msg.context))
        continue
      }
      if (ev.kind === 'state-patch') {
        // The rev guard makes a replay idempotent within one session. A seal
        // clears the rev it compares against, so it is mutateThread that keeps a
        // sealed run's patches out.
        await mutateThread((t) => applyStatePatch(t, ev.msg.ops, ev.msg.rev))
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
        await mutateTask(file, (t) => {
          applyUpdate(t, { ...u, cursor: u.seq })
        }).catch(() => {})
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
    closeRunChannel(runId)
  }
}

// Tasks with an agent run (and its queue drain) in flight, keyed by project+id.
// Guards against spawning a second concurrent process on the same session: a
// follow-up that arrives while this is set is appended to the task's `queued`
// array and picked up by the active drainer instead.
const running = new Set<string>()

function claimTaskRun(project: Project, id: string): boolean {
  const key = taskKey(project.slug, id)
  if (running.has(key)) return false
  running.add(key)
  touchApp(project.slug, id, 'ride')
  return true
}

// A run is being dispatched or is live. `running` covers the moment before the
// daemon connection hands back a runId.
function hasLiveRun(slug: string, id: string, task: Task): boolean {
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

async function driveClaimedTask(project: Project, id: string): Promise<void> {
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
          // `system` loses the sender: one crossing covers a batch that can mix
          // senders.
          const at = new Date().toISOString()
          recordStatusTransition(t, 'riding', at, 'system')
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

// Tell the daemon a task is done with its checkout, once nothing can still
// need it: landed (or archived), no drainer, no run or open ride — archive's
// own test for a live run, which also holds across a server restart before
// recovery reclaims the task — and no hook fires still to dispatch, so a hook
// reads the worktree rather than the root it falls back to once the worktree
// is gone.
//
// Called wherever one of those conditions can come true: a status write that
// lands, an archive, a drainer exiting, a hook dispatch finishing. Sent for
// every project — the daemon owns whether there is a worktree to remove.
export async function releaseCheckoutIfAtRest(slug: string, id: string): Promise<void> {
  const project = PROJECT_BY_SLUG.get(slug)
  if (!project) return
  try {
    if (running.has(taskKey(slug, id)) || hookDispatchInFlightFor(project, id)) return
    const live = await readTask(project.dataDir, id)
    const task = live ?? (await readTask(project.archiveDir, id))
    if (!task) return
    // Its turn ending may be what the owner was waiting on.
    if (task.worktreeOf) return await releaseCheckoutIfAtRest(slug, task.worktreeOf)
    const managerEnded = !!(await endedManager(project, task))
    if (!checkoutReleasable(task, { archived: !live, managerEnded })) return
    const sharing = (await readTasks(project.dataDir)).filter((t) => t.worktreeOf === id)
    // After the last await, so a turn that started meanwhile still holds it.
    // A sharing task's hooks read this checkout too. Its queued messages don't
    // hold it: runTurn won't run them while a task managing it has ended.
    const holds = (t: Task) =>
      hasLiveRun(slug, t.id, t) ||
      !!t.pendingHooks?.length ||
      hookDispatchInFlightFor(project, t.id)
    if (running.has(taskKey(slug, id)) || sharing.some(holds)) return
    sendToDaemon({ type: 'release-checkout', project: slug, taskId: id })
  } catch (e) {
    console.warn(
      `release-checkout for ${slug}/${id} failed:`,
      e instanceof Error ? e.message : String(e),
    )
  }
}

// Per project, the tasks whose row started an app that lander is running, as
// the daemon last reported them.
let tasksWithApps = new Map<string, string[]>()

function touchApp(project: string, taskId: string, reason: 'activity' | 'ride'): void {
  sendToDaemon({ type: 'app-touch', project, taskId, reason })
}

async function recordCleanupFailure(slug: string, id: string, error: string): Promise<void> {
  const project = PROJECT_BY_SLUG.get(slug)
  if (!project) return
  try {
    await mutateTaskInPools(project, id, (t) => {
      pushEventItem(t, { eventKind: 'cleanup-failed', reason: error }, new Date().toISOString())
    })
  } catch (e) {
    console.warn(
      `could not record the failed cleanup for ${slug}/${id}:`,
      e instanceof Error ? e.message : String(e),
    )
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
// `by` names who launched it, for the hook a resulting un-wedge would fire: the
// scheduler when the sweep reaches a due task, the human when they press Launch.
// Parameterized rather than assumed `system` because both callers are real, and
// the UI's button is the one a `wedged/human/` hook would care about.
// `trigger` is what fired: the sweep's time or await arm (naming the awaited
// tasks whose landing fired it), or the human's Launch button.
async function launchTask(
  project: Project,
  id: string,
  by: string,
  trigger: LaunchTrigger,
): Promise<boolean> {
  const landed = trigger.kind === 'await' ? trigger.landed : undefined
  const file = path.join(project.dataDir, `${id}.json`)
  let go = false
  let claimed = false
  await mutateTask(file, (t) => {
    // Launch on the trigger that fired; the scheduler only calls us once one has.
    // A time or await clears both of those, so the OR fallback doesn't re-fire
    // the task after it's running.
    if (running.has(taskKey(project.slug, id))) return
    const fire = trigger.kind === 'watch' ? trigger : undefined
    const watch = fire ? t.watch : undefined
    if (fire) {
      if (!watch || watch.armedAt !== fire.armedAt || t.status === 'wedged') return
    } else if (!t.scheduledFor && !t.waitingFor) return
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
    recordStatusTransition(
      t,
      'riding',
      new Date(Date.parse(at) - 1).toISOString(),
      by,
    )
    t.status = 'riding'
    t.updatedAt = at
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
    go = true
  }, () => {
    if (go) claimed = claimTaskRun(project, id)
  }).catch(() => {})
  if (claimed) void driveClaimedTask(project, id)
  return go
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
  const file = path.join(project.dataDir, `${id}.json`)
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

  let drive = false
  let claimed = false
  await mutateTask(file, (t) => {
    // A message waits for a launch that has not happened yet, or a wedged task's
    // deferred recovery — not for a ride the task scheduled for itself.
    if (!hasOwnScheduledRide(t)) {
      if (t.scheduledFor && Date.parse(t.scheduledFor) > now) return
      if (t.waitingFor?.length) return
    }
    const pending = t.scheduledMessages ?? []
    const due = pending.filter(isDue)
    if (!due.length) return
    const rest = pending.filter((m) => !isDue(m))
    if (rest.length) t.scheduledMessages = rest
    else delete t.scheduledMessages
    const at = new Date().toISOString()
    // Delivery revives a wedged/landed recipient, same as a live send; record
    // the transition a hair ahead of the messages so the timeline orders right.
    //
    // `system`, and this is a known gap rather than a choice: delivery happens
    // on the scheduler, long after the sender is gone, so a human's `lander send
    // --date` arrives here indistinguishable from a timer. A hook under
    // `unwedged/human/` will not see it. Fixing it means recording the
    // originator on the ScheduledMessage at send time.
    recordStatusTransition(
      t,
      'riding',
      new Date(Date.parse(at) - 1).toISOString(),
      'system',
    )
    // Append (and queue) the due messages. If any is a relaunch, applyDueMessages
    // seals the session and records the divider before appending, so the
    // delivering turn mints a fresh assistant session — the deferred analog of
    // the immediate /relaunch endpoint.
    applyDueMessages(t, due, at)
    t.status = 'riding'
    t.updatedAt = at
    drive = true
  }, () => {
    if (drive) claimed = claimTaskRun(project, id)
  }).catch(() => {})
  // Mirror the /messages endpoint: a run already in flight drains the queue when
  // it finishes; otherwise start a drainer now.
  if (claimed) void driveClaimedTask(project, id)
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

function markChildrenSeen(t: Task, seen: Record<string, string>): void {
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
async function readProjectFamily(project: Project): Promise<Family> {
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
async function managedDescendants(dir: string, id: string): Promise<string[]> {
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
const archiving = new Set<string>()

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
async function endManagedTasks(project: Project, id: string): Promise<void> {
  try {
    for (const child of await managedDescendants(project.dataDir, id)) {
      const runId = (await readTask(project.dataDir, child))?.runId
      if (runId) await interruptRun(project, child, runId)
      void releaseCheckoutIfAtRest(project.slug, child)
    }
  } catch (e) {
    console.warn(
      `ending the managed tasks of ${project.slug}/${id} failed:`,
      e instanceof Error ? e.message : String(e),
    )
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
  let drive = false
  let claimed = false
  await mutateTask(path.join(project.dataDir, `${parent}.json`), (t) => {
    if (t.status !== 'riding' || t.runId || openRide(t) || t.queued?.length) return
    const at = new Date().toISOString()
    drive = queueChildResults(t, family, at)
    if (drive) t.updatedAt = at
  }, () => {
    if (drive) claimed = claimTaskRun(project, parent)
  }).catch(() => {})
  if (claimed) void driveClaimedTask(project, parent)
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

  let drive = false
  let claimed = false
  await mutateTask(path.join(project.dataDir, `${to}.json`), (t) => {
    if (t.status === 'landed') return
    const seen = answer ? (t.childrenSeen?.[answer.child] ?? '') : ''
    // The parent has read this answer, or been delivered it, in the meantime.
    if (answer && seen >= answer.endedAt) return
    const at = new Date().toISOString()
    // Treated as a message from another task (POST /messages carries the
    // reasoning). A notified task has always run, so only its time can go.
    if (!hasOwnScheduledRide(t)) delete t.scheduledFor
    // Revives a wedged target, same as any delivered message, and records the
    // crossing a hair ahead so the timeline orders right. `system`, because the
    // scheduler is what delivered it — the notifying task's turn was over.
    recordStatusTransition(
      t,
      'riding',
      new Date(Date.parse(at) - 1).toISOString(),
      'system',
    )
    const event = pushEventItem(t, { eventKind: 'notified', title: t.title }, at)
    queueEventPrompt(t, event, notice.text, at, { lander: 'answer' }, notice.attachments)
    // Seen is a high-water mark, so an unread earlier ride holds it back, and
    // this answer is repeated when that ride is delivered.
    if (answer && seen >= answer.previousEndedAt)
      markChildrenSeen(t, { [answer.child]: answer.endedAt })
    t.status = 'riding'
    t.updatedAt = at
    drive = true
  }, () => {
    if (drive) claimed = claimTaskRun(project, to)
  }).catch(() => {})
  if (claimed) void driveClaimedTask(project, to)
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
// process dies and `tsx watch` brings it back.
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

// How many tasks per project may have their fires dispatched in one sweep. A
// rate limit, paired with the instance-wide ceiling on concurrent hook hosts in
// hook-runs.ts — this one keeps a backlog from being fired off all at once, that
// one keeps the daemon from holding forty Node processes at a time.
//
// Per project rather than global: the sweep walks PROJECTS in order and readdir
// in order, so a single global budget would be consumed by the same early tasks
// in the same early project every pass, and later projects would never dispatch
// at all — silently, since a hold records nothing.
const MAX_HOOK_DISPATCHES_PER_SWEEP = 4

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

// The base URL a hook host calls back on.
function hookApi(): string {
  return process.env.LANDER_PUBLIC_API?.trim() || `http://localhost:${port}`
}

async function sweepOnce(): Promise<void> {
  const now = Date.now()
  const api = hookApi()
  for (const project of PROJECTS) {
    let names: string[]
    try {
      names = await readdir(project.dataDir)
    } catch {
      continue
    }
    let dispatched = 0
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
      // Dispatch this task's recorded fires. ABOVE the `running` guard below,
      // for the same reason scheduled-message delivery is: `running` holds every
      // task with a live driveTask, including one working through a chain of
      // queued turns, which is the common shape here. Below it, a busy task's
      // fires would sit until its whole chain ended — and the symptom would be
      // "hooks run late".
      //
      // Not awaited: a body may run for minutes, and the sweep also delivers
      // every project's scheduled messages. dispatchPendingHooks has its own
      // per-task guard and never rejects.
      // A task whose previous dispatch is still in flight consumes no budget:
      // otherwise four long-running bodies would spend the whole per-project
      // allowance on every sweep they span — a dozen or more — while every
      // other task in the project waited, silently, since a hold records
      // nothing.
      if (
        task.pendingHooks?.length &&
        !hookDispatchInFlightFor(project, id) &&
        dispatched < MAX_HOOK_DISPATCHES_PER_SWEEP
      ) {
        dispatched++
        // A landed task's checkout waits for its fires (releaseCheckoutIfAtRest),
        // so each dispatch that finishes is a chance it can now go.
        void dispatchPendingHooks(project, id, { api }).then(() =>
          releaseCheckoutIfAtRest(project.slug, id),
        )
      }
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
          'system',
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

function watcherRunRequest(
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
      await launchTask(project, id, 'system', {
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
      recordStatusTransition(
        t,
        'wedged',
        at,
        'system',
        undefined,
        `watcher ${watch.watcher} failed: ${outcome.error}`,
      )
      t.status = 'wedged'
      t.updatedAt = at
    }).catch(() => {})
  } finally {
    watchesInFlight.delete(key)
  }
}

// The latest telemetry snapshot each flow pushed, keyed by FLOW NAME (decision
// 6). A producing flow owns the fetch + refresh schedule and sends a `telemetry`
// message on each refresh, which lands here via the WS handler; the server only
// caches the items and serves them (the tasks poll embeds them, /api/telemetry
// returns them). The server never learns what the items mean, nor reads any
// credential — which is what lets it move into a credential-less container later.
const telemetryCache = new Map<string, TelemetryItem[]>()

// The shared secret that marks a request as coming from the human's browser
// (vs. a task's `lander` CLI). Prefer the env var dev.mjs sets — it hands the
// same value to Vite so the client can send it — and fall back to a persisted
// file so a manual API restart keeps the value the running browser already
// holds. Generated on first use.
//
// Tasks don't get this in their env — but only because two things keep it out:
// dev.mjs hands it to this process alone rather than to the environment all
// three processes inherit, and the daemon deletes its own copy once it has read
// it (server/secrets.ts). Both were absent until recently, and the value did
// reach every task's shell, where presenting it here resolves as `ui`.
//
// It is not out of a task's reach, and nothing here can put it there: a fully
// adversarial task on the same machine can read the file, fetch it from the Vite
// dev server, or read another process's exec-time environment. That is inherent
// to running untrusted agents as the same user. What the two measures above buy
// is that it no longer arrives by default, in every shell, for free.
async function loadUiToken(): Promise<string> {
  const fromEnv = process.env.LANDER_UI_TOKEN?.trim()
  if (fromEnv) return fromEnv
  const file = path.join(DATA_ROOT, '.ui-token')
  try {
    const existing = (await readFile(file, 'utf8')).trim()
    if (existing) return existing
  } catch {
    // not yet created
  }
  const token = randomUUID()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, token + '\n', { mode: 0o600 })
  return token
}

const UI_TOKEN = await loadUiToken()

// Who made a mutating request. `ui` is the trusted human browser (presented the
// UI token) and may grant any permission. `task` is an authenticated task (sent
// a matching X-Lander-Token for the id it claims) and may only pass on perms it
// holds itself. `anon` is an unidentified caller and may grant nothing.
type Principal =
  | { kind: 'ui' }
  | { kind: 'task'; task: Task; slug: string; id: string }
  | { kind: 'anon' }

async function resolvePrincipal(req: {
  header(name: string): string | undefined
}): Promise<Principal> {
  if (req.header('x-lander-ui-token') === UI_TOKEN) return { kind: 'ui' }
  const token = req.header('x-lander-token')
  const taskId = req.header('x-lander-task')
  const projectSlug = req.header('x-lander-project')
  if (token && taskId && projectSlug && TASK_ID.test(taskId)) {
    const project = PROJECT_BY_SLUG.get(projectSlug)
    const task = project && (await readTask(project.dataDir, taskId))
    // Constant value compare is fine here: the token is a random UUID, so a
    // timing side-channel doesn't meaningfully narrow the search space. The
    // header id is the task's id, carried on the principal so callers needn't
    // re-read the (legacy-named) field off the task.
    if (task && task.token && task.token === token)
      return { kind: 'task', task, slug: projectSlug, id: taskId }
  }
  return { kind: 'anon' }
}

function isSelfPrincipal(principal: Principal, project: Project, id: string): boolean {
  return principal.kind === 'task' && principal.slug === project.slug && principal.id === id
}

// Whether the calling task launched this one, the test for one task landing,
// pacing, or archiving another. A task saved before spawnedByProject existed
// counts as the caller's when the caller's id is unique across projects.
async function launchedBy(
  task: Pick<Task, 'spawnedBy' | 'spawnedByProject'>,
  principal: Extract<Principal, { kind: 'task' }>,
): Promise<boolean> {
  if (task.spawnedBy !== principal.id) return false
  if (task.spawnedByProject !== undefined) return task.spawnedByProject === principal.slug
  try {
    const matches = await taskLinkIndex.linksForId(principal.id)
    return matches.length === 1 && matches[0].projectSlug === principal.slug
  } catch {
    return false
  }
}

async function recordPrincipalTaskAction(
  principal: Principal,
  targetProject: Project,
  action: TaskActionInput,
  at: string,
): Promise<void> {
  if (
    principal.kind !== 'task' ||
    isSelfPrincipal(principal, targetProject, action.target.id)
  )
    return
  const actorProject = PROJECT_BY_SLUG.get(principal.slug)
  if (!actorProject) return
  await recordTaskAction(
    path.join(actorProject.dataDir, `${principal.id}.json`),
    action,
    at,
    mutateTask,
  )
}

function hookBy(principal: Principal, projectSlug: string, taskId: string): string {
  if (principal.kind === 'ui') return 'human'
  if (principal.kind === 'task')
    return principal.slug === projectSlug && principal.id === taskId ? 'agent' : 'task'
  return 'system'
}

// Note that a human touched this task, which resets the runaway bound on the
// actions hooks are allowed to take against it. Every UI-principal route that
// touches a task calls this, not just `/messages`: a human who only ever answers
// a task's asks and un-wedges it from the kebab is contacting it just as
// unmanufacturably as one who types, and a bound that never reset would leave a
// hook permanently dead on that task while reporting "bound" — indistinguishable
// from a runaway it correctly stopped.
function noteHumanContact(
  task: { hookActionsResetAt?: string },
  principal: Principal,
  at: string,
): void {
  if (principal.kind === 'ui') task.hookActionsResetAt = at
}

export const app = new Hono<{ Variables: { principal: Principal } }>()

// Times every request; writes nothing until the boot block below gives it a
// file, so tests importing `app` leave no log behind.
let writeSlowLine: ((line: string) => void) | null = null
const slowLog = createSlowLog((line) => writeSlowLine?.(line))
app.use('*', slowLog.middleware)

app.use('/api/*', async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()

  const principal = await resolvePrincipal(c.req)
  c.set('principal', principal)
  // Hook callbacks validate their per-fire credentials in their route handlers.
  const hookCallback = c.req.header('x-lander-hook-token') !== undefined && (
    (c.req.method === 'POST' && /^\/api\/[^/]+\/(?:hooks\/materialize|tasks(?:\/[^/]+\/messages)?)$/.test(c.req.path)) ||
    (c.req.method === 'PATCH' && /^\/api\/[^/]+\/tasks\/[^/]+$/.test(c.req.path))
  )
  if (principal.kind === 'anon' && !hookCallback)
    return c.json({ error: 'authentication required' }, 401)
  await next()
})

// The per-flow status telemetry each producing adapter pushes, as an { agent:
// items } map — the same cache the tasks poll embeds. Opaque to the server; empty
// object until the first push lands. (The Claude flow publishes two usage meters
// here; other flows publish their own items or none.)
app.get('/api/telemetry', (c) =>
  c.json(Object.fromEntries(telemetryCache)),
)

// List the configured projects; the first is the default the UI redirects to.
app.get('/api/projects', (c) =>
  c.json(PROJECTS.map((p) => ({ path: p.path, slug: p.slug }))),
)

app.get('/api/task-links', async (c) => {
  try {
    const snapshot = await taskLinkIndex.snapshot()
    c.header('ETag', snapshot.etag)
    c.header('Cache-Control', 'no-cache')
    if (etagMatches(c.req.header('if-none-match'), snapshot.etag))
      return c.body(null, 304)
    return c.json({ links: snapshot.links })
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500)
  }
})

// The stats dashboard's facts across every configured project, each tagged with
// its project's slug so the client can narrow to one without a refetch.
app.get('/api/stats', async (c) => {
  try {
    return c.json(await readStats(PROJECTS))
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500)
  }
})

app.get('/api/:project/tasks', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    // By default only active tasks are listed; `?archived=1` lists only the
    // archived ones instead, each tagged so the UI can mark the row and offer
    // Restore.
    // Flow status telemetry rides along with every tasks poll so the client never
    // has to decide when it's stale (the producing adapter refreshes and pushes it
    // — decision 6). It's global, not per-project — the same { agent: items } map
    // on every project's response.
    const telemetry = Object.fromEntries(telemetryCache)
    // So do the project's flows, for the same reason: a daemon's announcement
    // changes the picker options and grant capabilities without changing any task.
    const flows = flowRegistry(project.slug)
    // `?view=summary` serves each task without its conversation (see
    // taskSummary). Opt-in: with no param the response is what it always was,
    // so the running client and any third-party caller are unaffected.
    const summary = c.req.query('view') === 'summary'
    const archived = c.req.query('archived') === '1'
    const pool = archived ? project.archiveDir : project.dataDir
    const tag = <T extends object>(t: T) => (archived ? { ...t, archived: true } : t)
    // `?q=` searches each listed task's conversation, so a caller that lists
    // summaries can still find tasks by what was said in them.
    // `?expand=<id>:<n>,…` sets how many matches a task lists, in place of the
    // default.
    const query = (c.req.query('q') ?? '').trim().toLowerCase()
    const limits = new Map(
      (c.req.query('expand') ?? '').split(',').flatMap((pair) => {
        const [id, n] = pair.split(':')
        const limit = Number(n)
        return Number.isInteger(limit) && limit > 0 ? [[id, limit] as const] : []
      }),
    )
    let tasks: object[]
    let indexed: { id: string; index: ConversationIndex }[]
    if (summary) {
      const listed = (await readListed(pool)).flatMap(({ id, value }) =>
        value ? [{ id, ...value }] : [],
      )
      tasks = listed.map(({ summary: s }) => tag(s)).sort(newestFirst)
      indexed = listed
    } else {
      const full = await readTasks(pool)
      tasks = full.map((t) => publicTask(tag(t)))
      indexed = query ? full.map((t) => ({ id: t.id, index: conversationIndex(t) })) : []
    }
    return c.json({
      tasks,
      apps: tasksWithApps.get(project.slug) ?? [],
      telemetry,
      flows,
      ...(query
        ? {
            search: {
              query,
              matches: searchTasks(indexed, query, limits),
            } satisfies TaskSearch,
          }
        : {}),
    })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// A single task by id (for `lander view`). Same public shape as the list, plus,
// with `?conversation=folded|expanded`, the conversation as plain text
// (conversationText) — rendered here so the dependency-free CLI folds turns with
// the same code the UI does.
app.get('/api/:project/tasks/:id', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const conversation = c.req.query('conversation')
  const respond = (task: Task) =>
    c.json({
      ...publicTask(task),
      ...(conversation === 'folded' || conversation === 'expanded'
        ? {
            conversation: conversationText(task, {
              expand: conversation === 'expanded',
            }),
          }
        : {}),
    })
  let viewed: Task | undefined
  const response = await withMutationLock(taskKey(project.slug, id), async () => {
    const task = await readTask(project.dataDir, id)
    if (task) {
      viewed = task
      return respond(task)
    }
    // Fall back to the archive under the same lock as pool moves, so restore
    // cannot slip between the two probes and manufacture a false 404.
    const archived = await readTask(project.archiveDir, id)
    if (archived) return respond({ ...archived, archived: true })
    return c.json({ error: noTask(id) }, 404)
  })
  if (viewed?.managed)
    await recordParentView(project, viewed, await resolvePrincipal(c.req))
  return response
})

// A parent's view counts as reading every ride of the child that had ended by
// then, whatever part of it the caller went on to print.
async function recordParentView(
  project: Project,
  child: Task,
  viewer: Principal,
): Promise<void> {
  if (viewer.kind !== 'task' || viewer.slug !== project.slug) return
  if (viewer.id !== child.spawnedBy) return
  const endedAt = child.rides?.filter((r) => r.endedAt).at(-1)?.endedAt
  if (!endedAt) return
  await mutateTask(path.join(project.dataDir, `${viewer.id}.json`), (t) => {
    markChildrenSeen(t, { [child.id]: endedAt })
  }).catch(() => {})
}

// A SIBLING of the /flows/:name resolver below, not a replacement: that one
// serves the unrelated user command-flow scripts for the `lander flow` CLI. The
// two notions of "flow" converge in step 6; the different segment count keeps
// them from colliding until then.
app.get('/api/:project/flows', (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  return c.json({ flows: flowRegistry(project.slug) })
})

// A trigger or principal, as the directory level naming it. An open set — adding
// a principal must not mean editing a union here — so this validates the shape of
// a directory name rather than enumerating the values.
const HOOK_SEGMENT = /^[\w][\w.-]{0,63}$/

// What this project's tree declares under `.lander/hooks/`, and what each
// declared version's approval state is. The daemon answers the git half (the
// server has no repository access); the store answers the approval half.
//
// `?trigger=` and `?by=` narrow it to what one transition would select — `by`
// implying `any` alongside it, as dispatch does. `?task=` resolves against that
// task's own checkout, which is the tree whose hooks would actually run for it;
// without it the project root answers.
//
// Identified callers only. It exposes no file content — paths, blobs and states —
// but it does describe the project's tree, and an anon caller has no business
// with it.
app.get('/api/:project/hooks', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const principal = await resolvePrincipal(c.req)
  if (principal.kind === 'anon') return c.json({ error: 'not authorized' }, 403)

  const trigger = c.req.query('trigger')
  const by = c.req.query('by')
  for (const [name, value] of [
    ['trigger', trigger],
    ['by', by],
  ] as const)
    if (value !== undefined && !HOOK_SEGMENT.test(value))
      return c.json({ error: `invalid ${name}` }, 400)
  const select: HookSelector[] | undefined =
    trigger && by
      ? selectorsFor(trigger, by)
      : trigger
        ? [{ trigger }]
        : by
          ? [{ by }]
          : undefined

  let checkout: Awaited<ReturnType<typeof taskCheckout>> | {} = {}
  const taskId = c.req.query('task')
  if (taskId) {
    if (!TASK_ID.test(taskId)) return c.json({ error: 'invalid task id' }, 400)
    checkout = await taskCheckout(project, taskId)
    if (!checkout) return c.json({ error: await noSuchTask(project, taskId) }, 404)
  }

  const result = await resolveProjectHooks({
    project,
    ...(select ? { select } : {}),
    ...checkout,
  })
  if (!result.ok)
    return c.json(
      { error: result.error },
      result.status as ContentfulStatusCode,
    )
  return c.json(result.hooks)
})

// A hook module's path, as the tree carries it. Validated on the way into the
// store because the store is keyed by it — never used to open a file here, since
// the server reads no repository.
//
// It must accept exactly what the daemon's parseHookPath enumerates, or a hook
// this endpoint has just listed as pending would fail to approve with no way
// forward. Written as the same segment walk rather than as a regex mirroring it:
// the two live on opposite sides of the WebSocket and cannot share code, so the
// closer they read the likelier they stay in step. (A regex here had a real bug —
// `(?!\.\.?$)` anchors at the end of the STRING, so it rejected a trailing `..`
// and admitted `.lander/hooks/../../evil.js`.)
function isHookPath(p: string): boolean {
  if (p.includes('\n')) return false
  const parts = p.split('/')
  if (parts.length !== 5) return false
  const [dot, hooks, trigger, by, file] = parts
  if (dot !== '.lander' || hooks !== 'hooks' || !file.endsWith('.js')) return false
  const name = file.slice(0, -'.js'.length)
  return [trigger, by, name].every((s) => s !== '' && s !== '.' && s !== '..')
}
// A whole object name. Git's short forms are unambiguous to git and useless
// here: the store is a set of exact strings, so a prefix is an entry that can
// never match the pair it was meant to approve.
const BLOB_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/

// Read the (path, blob) pair a content-approval request names.
async function hookPairFromBody(req: {
  json<T>(): Promise<T>
}): Promise<{ pair?: { path: string; blob: string }; error?: string }> {
  const body = await req.json<{ path?: unknown; blob?: unknown }>()
  const p = typeof body.path === 'string' ? body.path : ''
  const blob = typeof body.blob === 'string' ? body.blob : ''
  if (!isHookPath(p)) return { error: 'invalid hook path' }
  if (!BLOB_ID.test(blob)) return { error: 'invalid blob id' }
  return { pair: { path: p, blob } }
}

// Approve one version of one hook. The pair, not the blob: with the trigger in
// the path, the same content at a different path fires at a different time.
//
// Human-only, like granting a tool rule and for a stronger reason — an approved
// hook runs unattended, with daemon privileges, so this is approving an entry
// point rather than a behavior. A task must not be able to approve its own.
app.post('/api/:project/hooks/approve', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to approve hooks' }, 403)
  const { pair, error } = await hookPairFromBody(c.req)
  if (!pair) return c.json({ error }, 400)
  await approveHookPairs(project.hooksFile, [pair], 'content', {
    at: new Date().toISOString(),
  })
  return c.json({ ok: true })
})

app.get('/api/watchers', async (c) => {
  const { enabled } = await readWatchersStore(WATCHERS_FILE)
  return c.json({
    watchers: announcedWatchers().map((meta) => ({
      ...meta,
      enabled: enabled.includes(meta.name),
    })),
  })
})

// Human-only, like approving a hook: a watcher reads outside systems with the
// user's credentials, so a task must not be able to switch one on for itself.
app.post('/api/watchers/:name', async (c) => {
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to switch watchers' }, 403)
  const { enabled } = await c.req.json<{ enabled?: unknown }>()
  if (typeof enabled !== 'boolean')
    return c.json({ error: 'enabled must be true or false' }, 400)
  const store = await setWatcherEnabled(WATCHERS_FILE, c.req.param('name'), enabled)
  return c.json({ enabled: store.enabled })
})

// The last gate before a hook body is imported: the host asks whether the pair
// it was dispatched with is approved *now*, and refuses to materialize if not.
//
// Approval gates materialization, not only dispatch. A dispatch and its run are
// separated by a process spawn and a `git cat-file`, and a human revoking an
// approval in that window must be obeyed — otherwise "revoke" means "stop the
// next one", which is not what the button says.
//
// Answered by the server rather than the daemon because the approval store is
// the server's and the daemon holds no approval knowledge — the split increment
// A established. Three distinct answers, and the distinction between the first
// two matters: `credential-unknown` means this server restarted and no longer
// holds the token (it happens on every `server/**` edit, and must neither finish
// the fire nor read as a revocation), while `not-approved` is the real T7
// case.
app.post('/api/:project/hooks/materialize', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const cred = readHookCredential(c.req.header('x-lander-hook-token'))
  if (!cred || cred.project !== project.slug)
    return c.json(
      { error: 'unknown or expired hook credential', reason: 'credential-unknown' },
      401,
    )
  const body = await c.req.json<{ fireId?: unknown; path?: unknown; blob?: unknown }>()
  // The host may only ask about what it was dispatched with. A mismatch is a bug
  // or an attempt to widen the credential; either way it is not approved.
  if (
    body.fireId !== cred.fireId ||
    body.path !== cred.path ||
    body.blob !== cred.blob
  )
    return c.json(
      { error: 'credential does not cover this hook version', reason: 'mismatch' },
      403,
    )
  const store = await readHooksStore(project.hooksFile)
  const approvals = effectiveApprovals(store)
  if (!approvals.has(pairKey({ path: cred.path, blob: cred.blob })))
    return c.json(
      { error: 'this hook version is not approved', reason: 'not-approved' },
      403,
    )
  return c.json({ ok: true })
})

// Withdraw a content approval. A version that is also on the trust root keeps
// running: that approval came from the branch, and the way to withdraw it is to
// stop trusting the branch.
app.post('/api/:project/hooks/revoke', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to revoke hook approvals' }, 403)
  const { pair, error } = await hookPairFromBody(c.req)
  if (!pair) return c.json({ error }, 400)
  await revokeHookPairs(project.hooksFile, [pair])
  return c.json({ ok: true })
})

// Designate the branch whose hooks run without individual approval, or clear it
// (`ref: null`). A remote-tracking ref rather than a local branch: advancing one
// requires a push, so it passes whatever the remote enforces, where an agent that
// can merge could otherwise approve its own hook.
app.post('/api/:project/hooks/trust-root', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to set the trusted branch' }, 403)
  const body = await c.req.json<{ ref?: unknown }>()
  const raw = typeof body.ref === 'string' ? body.ref.trim() : ''
  if (body.ref !== null && typeof body.ref !== 'string')
    return c.json({ error: 'ref must be a string or null' }, 400)
  if (raw && !isSafeTrustRoot(raw))
    return c.json({ error: 'invalid branch name' }, 400)
  const store = await setTrustRoot(project.hooksFile, raw || null)
  return c.json({ ref: store.trustRoot ?? null })
})

// Flow names are bare filenames (<name>.js under the project's flows dir), so
// reject anything with path separators or dots that could traverse out of it.
const FLOW_NAME = /^[\w-]+$/

// Resolve a flow script's path for the `lander flow` CLI to import and run. The
// server only locates the file (keeping it the source of truth for where flows
// live); execution happens in the CLI, which shares this filesystem.
app.get('/api/:project/flows/:name', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const name = c.req.param('name')
  if (!FLOW_NAME.test(name)) return c.json({ error: 'invalid flow name' }, 400)
  const file = path.join(project.flowsDir, `${name}.js`)
  try {
    await stat(file)
    return c.json({ path: file })
  } catch {
    return c.json({ error: `unknown flow: ${name}` }, 404)
  }
})

// Upload one or more file/image attachments to a project's durable blob store,
// returning their refs ({id,name,mime,size}). The browser (paperclip) and the
// `lander --attach` CLI both POST here as multipart/form-data; each `file` part
// becomes one attachment. Only an identified caller may upload — the human
// (UI token) or an authenticated task — so an anon request can't fill the store.
// A follow-up POST /tasks or /messages carries the returned ids to associate them
// with a message. Over-size files 413; the whole request fails if any part does.
app.post('/api/:project/attachments', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const body = await c.req.parseBody({ all: true })
    // `all: true` yields a single value or an array per field; normalize the
    // `file` field to a flat list of the File parts the multipart body carried.
    const raw = body['file'] ?? body['files']
    const parts = (Array.isArray(raw) ? raw : [raw]).filter(
      (p): p is File => p instanceof File,
    )
    if (!parts.length) return c.json({ error: 'no files in upload' }, 400)
    const attachments: Attachment[] = []
    for (const part of parts) {
      const bytes = new Uint8Array(await part.arrayBuffer())
      attachments.push(
        await saveAttachment(project.attachmentsDir, {
          name: part.name,
          mime: part.type,
          bytes,
        }),
      )
    }
    return c.json({ attachments }, 201)
  } catch (e) {
    if (e instanceof AttachmentTooLargeError)
      return c.json(
        { error: `attachment too large (max ${MAX_ATTACHMENT_BYTES} bytes)` },
        413,
      )
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Stream an attachment's bytes from the durable store. Serves both the browser
// (thumbnails/downloads, UI token) and the daemon, which fetches here to
// materialize a task's files at turn time (authenticating with the task's
// LANDER_TOKEN). Only an identified caller may read; the store isn't scoped
// per-task, so any task in the project may fetch any of its attachments — fine
// under the same-project trust model.
app.get('/api/:project/attachments/:id', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const principal = await resolvePrincipal(c.req)
  if (principal.kind === 'anon')
    return c.json({ error: 'not authorized' }, 403)
  const id = c.req.param('id')
  if (!isAttachmentId(id)) return c.json({ error: 'invalid attachment id' }, 400)
  const meta = await readAttachmentMeta(project.attachmentsDir, id)
  const bytes = meta && (await readAttachmentBytes(project.attachmentsDir, id))
  if (!meta || !bytes) return c.json({ error: 'attachment not found' }, 404)
  // Hand Hono a plain ArrayBuffer view of the blob (a Node Buffer isn't one of
  // c.body's accepted body types).
  const ab = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  return c.body(ab, 200, {
    'content-type': meta.mime,
    'content-length': String(meta.size),
  })
})

// Attach a file a task produced to the turn that produced it. Multipart: a `file`
// part plus an optional `name` text field.
//
// Auth is narrower than the plain project upload, and that is the load-bearing
// part: uploading a blob is a project-wide right, but writing a ref onto task T's
// turn is a claim about what T produced, so only T itself (or the human) may post
// here. Reads need no route of their own — the ref carries a blob id, which the
// project-scoped download already serves.
app.post('/api/:project/tasks/:id/attachments', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    const principal = c.get('principal')
    if (principal.kind !== 'ui' && !isSelfPrincipal(principal, project, id))
      return c.json(
        { error: 'only the task itself may attach its own output' },
        403,
      )

    const body = await c.req.parseBody()
    const part = body['file']
    if (!(part instanceof File))
      return c.json({ error: 'no file in upload' }, 400)
    // The name is display-only here — the ref resolves by blob id — so it needs
    // sanitizing but no addressability check: nothing routes by it.
    const rawName =
      typeof body['name'] === 'string' && body['name'].trim()
        ? body['name']
        : part.name
    const name = sanitizeName(rawName)

    const bytes = new Uint8Array(await part.arrayBuffer())
    let blob: Attachment
    try {
      blob = await saveAttachment(
        project.attachmentsDir,
        { name, mime: part.type, bytes },
        MAX_TASK_OUTPUT_BYTES,
      )
    } catch (e) {
      if (e instanceof AttachmentTooLargeError)
        return c.json(
          { error: `attachment too large (max ${MAX_TASK_OUTPUT_BYTES} bytes)` },
          413,
        )
      throw e
    }

    const now = new Date().toISOString()
    let hosted = false
    await mutateTask(file, (t) => {
      hosted = recordAttachmentOnMessage(t, blob, now) !== undefined
      t.updatedAt = now
    })
    // Not an error when unhosted: the blob is saved and fetchable by id, so this
    // reports only that no turn will render it.
    return c.json({ attachment: blob, hosted }, 201)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Resolve a requested wakeup time from either `date` (any date/time the server
// can parse) or `wait` (minutes from now). The two are mutually exclusive. Used
// by task creation (`--date`/`--wait` on `lander new`) and by `lander ride`.
// Returns the ISO launch time, null when neither was given, or an error string
// for a bad/conflicting value — so a bad request fails loudly rather than
// silently creating something that never wakes.
function resolveSchedule(body: {
  date?: unknown
  time?: unknown
}): { scheduledFor: string | null } | { error: string } {
  const hasDate = typeof body.date === 'string' && body.date.trim() !== ''
  const hasTime = body.time !== undefined && body.time !== null
  if (hasDate && hasTime)
    return { error: '--date and --time are mutually exclusive' }
  if (hasDate) {
    const when = new Date((body.date as string).trim())
    if (Number.isNaN(when.getTime()))
      return { error: 'invalid schedule date/time' }
    return { scheduledFor: when.toISOString() }
  }
  if (hasTime) {
    const minutes =
      typeof body.time === 'number' ? body.time : Number(body.time)
    if (!Number.isFinite(minutes) || minutes <= 0)
      return { error: 'invalid time minutes' }
    return {
      scheduledFor: new Date(Date.now() + minutes * 60_000).toISOString(),
    }
  }
  return { scheduledFor: null }
}

function parseWatchBody(
  raw: unknown,
): { watcher: string; args: Record<string, string> } | { error: string } {
  const { watcher, args } = (raw ?? {}) as { watcher?: unknown; args?: unknown }
  if (typeof watcher !== 'string' || !watcher.trim())
    return { error: '--watch needs a watcher name' }
  if (args != null && (typeof args !== 'object' || Array.isArray(args)))
    return { error: 'watch args must be an object' }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(args ?? {})) {
    if (typeof v !== 'string') return { error: `watch arg ${k} must be a string` }
    out[k] = v
  }
  return { watcher: watcher.trim(), args: out }
}

// Resolve the repeating-relaunch flags (`lander relaunch --interval <minutes>`
// [`--repeat-count <n>` | `--repeat-until <when>`]) into a RepeatSpec, or null
// when `--interval` is absent (a one-shot relaunch). `--interval` gates the rest:
// the two bounds are meaningless without a cadence, and mutually exclusive with
// each other. `repeatCount` is the TOTAL number of relaunches in the series
// (including the first), so it maps to `remaining = count - 1` — the number that
// follow the first. `repeatUntil` is a parseable cutoff (same leniency as
// `--date`), stored as an ISO string the re-arm compares each successor against.
function resolveRepeat(body: {
  interval?: unknown
  repeatCount?: unknown
  repeatUntil?: unknown
}): { repeat: RepeatSpec | null } | { error: string } {
  const hasInterval = body.interval !== undefined && body.interval !== null
  const hasCount = body.repeatCount !== undefined && body.repeatCount !== null
  const hasUntil =
    typeof body.repeatUntil === 'string' && body.repeatUntil.trim() !== ''
  if (!hasInterval) {
    if (hasCount || hasUntil)
      return { error: '--repeat-count/--repeat-until require --interval' }
    return { repeat: null }
  }
  const interval =
    typeof body.interval === 'number' ? body.interval : Number(body.interval)
  if (!Number.isFinite(interval) || interval <= 0)
    return { error: 'invalid interval minutes' }
  if (hasCount && hasUntil)
    return { error: '--repeat-count and --repeat-until are mutually exclusive' }
  const repeat: RepeatSpec = { interval }
  if (hasCount) {
    const count =
      typeof body.repeatCount === 'number'
        ? body.repeatCount
        : Number(body.repeatCount)
    if (!Number.isInteger(count) || count < 1)
      return { error: 'invalid repeat count' }
    repeat.remaining = count - 1
  }
  if (hasUntil) {
    const when = new Date((body.repeatUntil as string).trim())
    if (Number.isNaN(when.getTime()))
      return { error: 'invalid repeat-until date/time' }
    repeat.until = when.toISOString()
  }
  return { repeat }
}

// The error for an id that names no task. Naming the id shows a caller what was
// looked up (a stray `--`, a typo), and "in this project" because a task can't
// reach tasks in other projects.
const noTask = (id: string) => `no task ${id} in this project`

// For a route that reads only the active pool, which would otherwise report an
// archived task as missing.
async function noSuchTask(project: Project, id: string): Promise<string> {
  return (await readTask(project.archiveDir, id)) ? `task ${id} is archived` : noTask(id)
}

// Validate an `after` body field (`--after`): the ids a task or a scheduled
// message waits on. Each must be a real task in this project, because a missing
// id counts as landed, so a typo would wake the waiter at once.
async function resolveAfter(
  project: Project,
  value: unknown,
  selfId?: string,
): Promise<{ waitFor: string[] } | { error: string }> {
  if (value === undefined || value === null) return { waitFor: [] }
  if (!Array.isArray(value) || !value.every((x) => typeof x === 'string'))
    return { error: '--after expects a list of task ids' }
  const ids = value as string[]
  for (const id of ids) {
    if (!TASK_ID.test(id)) return { error: `invalid --after task id: ${id}` }
    if (selfId && id === selfId) return { error: 'a task cannot wait on itself' }
    if (!(await readTask(project.dataDir, id)))
      return { error: `--after: ${await noSuchTask(project, id)}` }
  }
  // Guard against a deadlock cycle: if any awaited task already waits (directly
  // or transitively) on the awaiter, these edges would close a loop in which
  // each task waits on the next and none can ever land. Only reachable when the
  // awaiter already exists (`ride`, which passes selfId) — a freshly minted
  // `new` id is unreferenced, so its await edges can never close a cycle.
  if (selfId && (await awaitReaches(project, ids, selfId)))
    return { error: '--after would create a cycle' }
  return { waitFor: ids }
}

// Resolve a message's `attachments: id[]` body field to the full refs stored on
// the message: validate each id and look up its metadata sidecar in the project's
// durable store, rejecting any unknown id (a stale/foreign ref the daemon could
// never materialize). Returns [] for the common no-attachments case.
async function resolveAttachments(
  project: Project,
  value: unknown,
): Promise<{ attachments: Attachment[] } | { error: string }> {
  if (value === undefined || value === null) return { attachments: [] }
  if (!Array.isArray(value) || !value.every((x) => typeof x === 'string'))
    return { error: 'attachments expects a list of attachment ids' }
  const out: Attachment[] = []
  for (const id of value as string[]) {
    if (!isAttachmentId(id)) return { error: `invalid attachment id: ${id}` }
    const meta = await readAttachmentMeta(project.attachmentsDir, id)
    if (!meta) return { error: `attachment not found: ${id}` }
    out.push(meta)
  }
  return { attachments: out }
}

// Whether `target` is reachable from `ids` along the waitingFor graph — i.e.
// some awaited task already (transitively) waits on it. Used by resolveAfter to
// reject an await edge that would close a deadlock cycle. The visited set bounds
// the walk and keeps it terminating even over already-cyclic data.
async function awaitReaches(
  project: Project,
  ids: string[],
  target: string,
): Promise<boolean> {
  const seen = new Set<string>()
  const stack = [...ids]
  while (stack.length) {
    const id = stack.pop()!
    if (id === target) return true
    if (seen.has(id)) continue
    seen.add(id)
    const t = await readTask(project.dataDir, id)
    if (t?.waitingFor?.length) stack.push(...t.waitingFor)
  }
  return false
}

// Snapshot the awaited tasks (id + current title) for an `awaiting` event, so
// the UI can render them as links without a second lookup. A vanished task falls
// back to its short id. Ids are assumed pre-validated by resolveAfter.
async function describeAwaited(
  project: Project,
  ids: string[],
): Promise<{ id: string; title: string }[]> {
  const out: { id: string; title: string }[] = []
  for (const id of ids) {
    const t = await readTask(project.dataDir, id)
    out.push({ id, title: t?.title ?? id.slice(0, 8) })
  }
  return out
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

// A flowConfig's own bound, distinct from the 64 KiB flowState cap: this is
// launch-time configuration, not accumulated durable state.
const FLOW_CONFIG_MAX_BYTES = 16 * 1024

// Shape and size only — the server never interprets a flowConfig's contents.
function validateFlowConfig(
  value: unknown,
): { config?: Record<string, unknown> } | { error: string } {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value))
    return { error: 'flowConfig must be a JSON object' }
  const size = JSON.stringify(value).length
  if (size > FLOW_CONFIG_MAX_BYTES)
    return {
      error: `flowConfig too large (${size} bytes, max ${FLOW_CONFIG_MAX_BYTES})`,
    }
  return { config: value as Record<string, unknown> }
}

function resolveNewTaskFlow(
  slug: string,
  requested: unknown,
): { flow: string } | { error: string } {
  if (typeof requested !== 'string' || !requested.trim())
    return { error: 'flow is required' }
  const name = requested.trim()
  const flows = flowRegistry(slug)
  if (!flows.some((f) => f.name === name))
    return {
      error:
        `unknown flow: ${name}` +
        ` (available: ${flows.map((f) => f.name).join(', ') || 'none'})`,
    }
  return { flow: name }
}

app.post('/api/:project/tasks', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const body = await c.req.json<{
      title?: unknown
      message?: unknown
      date?: unknown
      time?: unknown
      after?: unknown
      managed?: unknown
      worktree?: unknown
      flow?: unknown
      flowConfig?: unknown
      attachments?: unknown
      key?: unknown
    }>()
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const rawMessage = typeof body.message === 'string' ? body.message : ''

    // `ctx.launch`: a hook creating a task for judgment that has to explore.
    //
    // A branch in this route rather than a route of its own — it wants the whole
    // of what creation does (flow resolution, the opening item, the title, the
    // first turn), and a parallel copy of 180 lines is how two paths drift. The
    // credential is read here and NOT through resolvePrincipal, because that is
    // browser/task identity resolver. Hook credentials authorize only the
    // callbacks that explicitly accept them.
    //
    // A present-but-unknown hook token must retain its retryable error response.
    // The server restarts on every `server/**` edit, taking the credential map
    // with it, so this is a routine answer and not an accusation.
    const hookToken = c.req.header('x-lander-hook-token')
    const cred = hookToken ? hookCredentialFor(hookToken, project.slug) : undefined
    if (hookToken !== undefined && !cred)
      return c.json(
        {
          ok: false,
          reason: 'credential-unknown',
          error: 'unknown or expired hook credential',
        },
        401,
      )
    const hookKey = typeof body.key === 'string' ? body.key : ''
    if (cred && !hookKey)
      return c.json({ ok: false, reason: 'error', error: 'key is required' }, 400)
    // A body with nothing to say has nothing to launch. Refused rather than
    // created, because `status` and `queued` below are computed from the message
    // AFTER the backlink is prepended — so an empty one would produce a riding
    // task whose entire prompt is "Launched by hook …", and spend a turn on it.
    if (cred && !rawMessage.trim())
      return c.json(
        { ok: false, reason: 'error', error: 'a hook launch needs a message' },
        400,
      )
    const hookTarget = cred ? await readTask(project.dataDir, cred.target) : undefined
    // What a deduped launch answers with: the task the original created.
    let existingTaskId: string | undefined
    if (cred && !hookTarget)
      return c.json(
        { ok: false, reason: 'error', error: 'the target task no longer exists' },
        404,
      )

    // Identify the caller once: it gates cross-project launches below and, when
    // a task spawned this one, is recorded as the spawner and message sender.
    const principal = c.get('principal')

    if (principal.kind === 'task' && principal.slug !== project.slug)
      return c.json(
        { error: 'a task may only launch tasks in its own project' },
        403,
      )

    const parent =
      hookTarget ?? (principal.kind === 'task' ? principal.task : undefined)
    const flowResolution = resolveNewTaskFlow(
      project.slug,
      body.flow ?? (parent ? taskFlow(parent) : undefined),
    )
    if ('error' in flowResolution)
      return c.json(
        cred
          ? { ok: false, reason: 'error', error: flowResolution.error }
          : { error: flowResolution.error },
        400,
      )
    const flow = flowResolution.flow

    const flowConfig = validateFlowConfig(body.flowConfig)
    if ('error' in flowConfig) return c.json({ error: flowConfig.error }, 400)
    if (!title && !rawMessage.trim())
      return c.json({ error: 'title or message is required' }, 400)
    if (title.length > TITLE_MAX_CHARS)
      return c.json(
        cred
          ? { ok: false, reason: 'error', error: titleTooLong }
          : { error: titleTooLong },
        400,
      )

    // A scheduled/awaiting task is created paced and launched later by the
    // scheduler. Resolve the launch triggers up front so a bad value fails loudly
    // rather than silently creating a task that never runs. The two combine: the
    // task launches on whichever fires first.
    const sched = resolveSchedule(body)
    if ('error' in sched) return c.json({ error: sched.error }, 400)
    const scheduledFor = sched.scheduledFor ?? undefined
    const awaited = await resolveAfter(project, body.after)
    if ('error' in awaited) return c.json({ error: awaited.error }, 400)
    const waitingFor = awaited.waitFor.length ? awaited.waitFor : undefined
    // Resolve any attachment refs up front so an unknown id fails the request
    // rather than creating a task whose opening message points at nothing.
    const attached = await resolveAttachments(project, body.attachments)
    if ('error' in attached) return c.json({ error: attached.error }, 400)
    const attachments = attached.attachments.length
      ? attached.attachments
      : undefined
    // Only defer when there's actually a message to run later; a deferred task
    // with nothing to do would just sit idle forever.
    const deferred =
      (scheduledFor !== undefined || waitingFor !== undefined) &&
      rawMessage.trim() !== ''

    // When a task spawns this one, the opening message records the spawner as its
    // sender, and the agent reads it named ahead of the words (attributedPrompt).
    // A hook's backlink names the hook and the task it fired on, and is composed
    // from the credential rather than from anything the body sent, so a body
    // cannot attribute its launch to a hook that is not itself. The title is
    // generated from rawMessage so the backlink can't skew it.
    const from =
      !cred && principal.kind === 'task'
        ? { task: principal.id, via: 'launch' as const }
        : undefined
    const message = cred
      ? `Launched by hook ${cred.name} on ${cred.target}:\n\n${rawMessage}`
      : rawMessage

    // Title is optional; when omitted, show a "…" placeholder and have haiku
    // name the task in the background so creation never blocks on it.
    const id = newTaskId()
    const now = new Date().toISOString()
    // The creation event's snapshot of any awaited tasks (for links), computed
    // before we build the record (the readTask calls are async).
    const createdAwaiting =
      deferred && waitingFor
        ? await describeAwaited(project, waitingFor)
        : undefined
    const task: Task = {
      id,
      flow,
      ...(flowConfig.config ? { flowConfig: flowConfig.config } : {}),
      title: title || '…',
      // An unnamed task is born needing a name, so the flag that drives the retry
      // is written with the record rather than when generation fails. The naming
      // child belongs to this process (see title.ts) and takes seconds to answer;
      // a `server/**` edit restarting us inside that window orphans it, and a flag
      // written only in ensureTitle's failure branch would never be written at
      // all — leaving a task called "…" with nothing left to name it.
      ...(title ? {} : { titlePending: true }),
      // Stored status is the collapsed vocabulary (`riding | wedged | landed`). A
      // deferred task stores `riding` with no open ride, so publicTask serves it
      // as `paced` (decorated with scheduledFor) until the scheduler launches
      // it; an immediate task rides while the agent works the opening message; a
      // task with no message is `wedged` — it needs the user to supply a first
      // prompt.
      status: message.trim() || deferred ? 'riding' : 'wedged',
      createdAt: now,
      updatedAt: now,
      // Read as of creation: the opening message (and launch event) are the
      // creator's own, so they don't warrant an unseen dot. Anything that lands
      // afterwards — the assistant reply, lifecycle events — is newer than this and
      // shows as unread until viewed.
      readThrough: now,
      // Provenance: when another task spawned this one, remember which, so it can
      // later land what it launched (see the PATCH land gate). A UI-started task
      // has no spawner.
      ...(principal.kind === 'task'
        ? {
            spawnedBy: principal.id,
            spawnedByProject: principal.slug,
            ...(body.managed === true ? { managed: true as const } : {}),
            ...(body.managed === true && body.worktree !== true
              ? { worktreeOf: principal.task.worktreeOf ?? principal.id }
              : {}),
          }
        : {}),
      // The hook that caused this task, or the one inherited from the task that
      // spawned it — so the exemption covers a chain and not just its head. A
      // hook-launched task has no spawnedBy, which is why these are separate
      // fields rather than one.
      ...(cred
        ? {
            hookOrigin: {
              path: cred.path,
              name: cred.name,
              fireId: cred.fireId,
              target: cred.target,
              projectSlug: project.slug,
            },
          }
        : principal.kind === 'task' && principal.task.hookOrigin
          ? { hookOrigin: principal.task.hookOrigin }
          : {}),
      // Authenticates this task's own callbacks (see Task.token).
      token: randomUUID(),
      // A fresh record is born at the current shape.
      shape: 2,
      items: [],
      // The opening message rides the same queue as follow-ups; driveTask drains
      // it (immediately, or when the scheduler launches a deferred task). It stays
      // as a user item in the log above for display.
      queued: message.trim() ? [attributedPrompt({ text: message, from })] : [],
      // Both triggers persist when deferred; the scheduler fires on whichever
      // comes first. Omitted entirely on an immediate task.
      ...(deferred && scheduledFor ? { scheduledFor } : {}),
      ...(deferred && waitingFor ? { waitingFor } : {}),
    }
    // The creation event, a hair before the opening message so the timeline shows
    // it ahead of that message. A task awaiting other tasks gets an "awaiting"
    // event (carrying them, for links) even with a time fallback — the condition is
    // what's shown; a purely time-deferred task gets "scheduled"; an immediate task
    // gets "launched" (the matching launch is re-recorded when it runs).
    pushEventItem(
      task,
      {
        eventKind: !deferred ? 'launched' : waitingFor ? 'awaiting' : 'scheduled',
        ...(title ? { title } : {}),
        ...(createdAwaiting
          ? { awaiting: createdAwaiting }
          : deferred && scheduledFor
            ? { scheduledFor }
            : {}),
      },
      new Date(Date.parse(now) - 1).toISOString(),
    )
    pushUserItem(task, message, now, {
      ...(attachments ? { attachments } : {}),
      ...(from ? { from } : {}),
    })

    // A hook's launch is recorded against the TARGET before the new task is
    // written, carrying the id this route has already minted. Two writes, in
    // this order, because the other order duplicates work: a crash after the
    // create and before the record leaves the retry no evidence, and it launches
    // a second reviewer. This order fails the other way — a record naming a task
    // that does not exist — which the catch below undoes.
    if (cred) {
      let deduped = false
      try {
        await mutateTask(path.join(project.dataDir, `${cred.target}.json`), (t) => {
          // A replay of an action already delivered, ahead of every refusal: the
          // launch happened, and the honest answer is the task it produced.
          const already = hookActionTaken(t, {
            hook: cred.path,
            fireId: cred.fireId,
            key: hookKey,
          })
          if (already) {
            deduped = true
            existingTaskId = already.taskId
            return
          }
          // Freshness, and nothing else. The nudge and the land refuse a wedged
          // or riding or scheduled target because they ACT on it; a launch
          // touches nothing but this record, so refusing to review a task whose
          // human happens to be holding a question would decline for a reason
          // that has nothing to do with the work.
          if (!freshHookFire(t, cred.fireId)) throw new HookRefusal('stale')
          // The bound last, so a refusal above never spends a slot.
          const accepted = acceptHookAction(t, {
            hook: cred.path,
            fireId: cred.fireId,
            key: hookKey,
            kind: 'launch',
            at: now,
            taskId: id,
          })
          if (!accepted.ok) throw new HookRefusal(accepted.reason)
          if (accepted.deduped) {
            deduped = true
            existingTaskId = accepted.entry.taskId
          }
        })
      } catch (e) {
        // Nested inside the route's own catch, which answers `{error}` at 500
        // with no `reason` — and the host reports neither a `bound` nor a
        // `stale` refusal it cannot name. Without this, the one verb that
        // creates tasks would stand itself down in silence.
        if (e instanceof HookRefusal)
          return c.json({ ok: false, reason: e.reason, error: e.message }, 403)
        throw e
      }
      if (deduped) return c.json({ ok: true, deduped: true, id: existingTaskId })
    }

    let creationClaimed = false
    try {
      // Both, not just the write: a failing `mkdir` reaches this route's outer
      // catch exactly as a failing `writeFile` does, and leaves the same record
      // naming a task that was never created.
      await mkdir(project.dataDir, { recursive: true })
      await withMutationLock(taskKey(project.slug, id), async () => {
        await writeTask(path.join(project.dataDir, `${id}.json`), task)
        if (message.trim() && !deferred)
          creationClaimed = claimTaskRun(project, id)
      })
    } catch (e) {
      // The task was recorded and then not created. Undo the record, or every
      // retry of this fire is answered "already launched" with an id that
      // resolves to nothing — `hookActionTaken` runs ahead of every refusal, so
      // nothing downstream would ever look again.
      if (cred)
        await mutateTask(
          path.join(project.dataDir, `${cred.target}.json`),
          (t) => dropHookAction(t, { hook: cred.path, fireId: cred.fireId, key: hookKey }),
        ).catch(() => {})
      throw e
    }

    // Fire-and-forget the title generation; the UI polls and picks it up. If it
    // fails, ensureTitle flags the task so the next wakeup retries.
    if (!title) void ensureTitle(project, id, rawMessage).catch(() => {})

    // Kick off the turn (driveTask hands it to the daemon); reply is appended
    // when it finishes. A deferred task waits for the scheduler instead.
    if (creationClaimed) void driveClaimedTask(project, id)

    // The target exists and any immediate drive has been claimed. Record the
    // task principal's successful launch intent on the actor; a hook launch is
    // accounted for on its target instead and must never be attributed from any
    // task headers a hook body happened to send.
    if (!cred) {
      const trigger = deferred && waitingFor
        ? {
            kind: 'awaiting' as const,
            tasks: waitingFor.map((waitId) => ({
              id: waitId,
              projectSlug: project.slug,
            })),
            ...(scheduledFor ? { scheduledFor } : {}),
          }
        : deferred && scheduledFor
          ? { kind: 'scheduled' as const, scheduledFor }
          : undefined
      await recordPrincipalTaskAction(
        principal,
        project,
        {
          action: 'launch',
          target: {
            id,
            projectSlug: project.slug,
            ...(title ? { title } : {}),
          },
          ...(trigger ? { trigger } : {}),
        },
        now,
      )
    }

    // A hook reads `ok`, not a task projection: `act()` in the host gates
    // success on that field and advances its dedupe ordinal only when it sees
    // it, so answering with the record would report every accepted launch as a
    // refusal and fold a fire's second launch into its first.
    if (cred) return c.json({ ok: true, id }, 201)
    return c.json(publicTask(task), 201)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})


// A hook's land: end the target when the judgment is that it is finished.
//
// Landing is preferred to nudging when the target looks done because it is
// reversible where a spent turn is not. That is only true if the wakeups survive,
// and they do not: the `landed` crossing deletes `scheduledFor` and
// `waitingFor`, and a reply restores status while restoring neither. So a target
// holding either trigger is refused, and the reversibility the choice rests on
// becomes a property rather than an assumption.
async function landFromHook(
  c: Context,
  project: Project,
  id: string,
  file: string,
  token: string,
  status: unknown,
  rawKey: unknown,
): Promise<Response> {
  const cred = hookCredentialFor(token, project.slug)
  if (!cred || cred.target !== id)
    return c.json(
      { ok: false, error: 'unknown or expired hook credential', reason: 'credential-unknown' },
      401,
    )
  if (status !== 'landed')
    return c.json(
      { ok: false, error: 'a hook may only set status to landed', reason: 'not-permitted' },
      403,
    )
  const key = typeof rawKey === 'string' && rawKey ? rawKey : ''
  if (!key) return c.json({ ok: false, error: 'key is required' }, 400)

  const now = new Date().toISOString()
  let deduped = false
  // Read before the mutation, whose callback can't wait on other tasks' files.
  const managing = unsettledChildren(id, await readProjectFamily(project))
  try {
    await mutateTask(file, (t) => {
      // A replay of an action already delivered, ahead of every refusal — the
      // land happened, so the target IS landed, and every check below would
      // refuse the replay for a state its own action produced.
      if (hookActionTaken(t, { hook: cred.path, fireId: cred.fireId, key })) {
        deduped = true
        return
      }
      // Every refusal before the bound, so a refusal never spends a slot.
      // Freshness first: a fire that has been overtaken should not have been
      // acted on at all, whatever the target's current state happens to be.
      if (!freshHookFire(t, cred.fireId)) throw new HookRefusal('stale')
      if (t.status === 'wedged') throw new HookRefusal('wedged')
      // Landing would end the managed tasks it is waiting on.
      if (managing.length) throw new HookRefusal('managing')
      // "Not riding" is not what publicTask derives: that reads an open ride or
      // a runId, and neither is set in the window after /messages queues a
      // prompt and before driveTask opens the ride. Landing there would leave a
      // turn riding on a landed task, since the crossing never touches `queued`.
      if (inFlight(project.slug, id, t)) throw new HookRefusal('riding')
      // The wakeup the crossing would silently delete.
      if (hasPendingTrigger(t)) throw new HookRefusal('scheduled')

      const accepted = acceptHookAction(t, {
        hook: cred.path,
        fireId: cred.fireId,
        key,
        kind: 'land',
        at: now,
      })
      if (!accepted.ok) throw new HookRefusal(accepted.reason)
      if (accepted.deduped) {
        deduped = true
        return
      }

      // Records the `landed` event and the fire. `byHook` rides onto that fire,
      // so the other hooks still see the landing, while the hook that landed
      // the target is not woken by its own landing.
      recordStatusTransition(t, 'landed', now, 'hook', cred.path)
      t.status = 'landed'
      t.updatedAt = now
    })
  } catch (e) {
    // The refusal carries its own prose, because the host reports it verbatim
    // and must not have to know the bound's value — which would mean importing
    // the server's task module into a process spawned fresh for every fire.
    if (e instanceof HookRefusal)
      return c.json({ ok: false, reason: e.reason, error: e.message }, 403)
    throw e
  }
  if (!deduped) void endManagedTasks(project, id)
  return c.json({ ok: true, ...(deduped ? { deduped: true } : {}) })
}

app.patch('/api/:project/tasks/:id', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)

    let task: Task
    try {
      task = JSON.parse(await readFile(file, 'utf8')) as Task
    } catch {
      return c.json({ error: await noSuchTask(project, id) }, 404)
    }

    const body = await c.req.json<{
      title?: unknown
      status?: unknown
      key?: unknown
    }>()

    // A stale hook credential must not fall through to an ordinary status change.
    const hookToken = c.req.header('x-lander-hook-token')
    if (hookToken !== undefined)
      return landFromHook(c, project, id, file, hookToken, body.status, body.key)

    const principal = c.get('principal')

    if (typeof body.title === 'string' && body.title.trim().length > TITLE_MAX_CHARS)
      return c.json({ error: titleTooLong }, 400)

    const selfInitiated = isSelfPrincipal(principal, project, id)
    if (
      (body.status === 'landed' || body.status === 'paced') &&
      principal.kind === 'task'
    ) {
      if (body.status === 'paced' && selfInitiated)
        return c.json({ error: 'a task may not pace itself' }, 403)
      if (!selfInitiated && !(await launchedBy(task, principal))) {
        const verb = body.status === 'landed' ? 'land' : 'pace'
        return c.json({ error: `a task may only ${verb} tasks it launched` }, 403)
      }
    }

    // A task that launched managed tasks said it would read their results.
    if (body.status === 'landed' && selfInitiated) {
      const unsettled = unsettledChildren(id, await readProjectFamily(project))
      if (unsettled.length)
        return c.json(
          {
            error:
              `managed tasks you launched are still working or have results you haven't read: ${unsettled.join(', ')}. ` +
              'End your turn to get their results, or land them first with `lander land <ids>`.',
          },
          409,
        )
    }

    // Any status change from anyone but the task's own CLI stops an in-flight
    // run: the run is being pulled out from under the agent — the human
    // redirecting a wedge or pacing it, or a spawner winding down a child it
    // launched. A task wedging or landing *itself* is finishing its own turn and
    // runs on, and the run stays live under the new status until its process
    // exits, which can be long after the agent's last word when it left
    // background work for the CLI to wait on. The interrupt fires after the
    // status write below; the run's reducer folds in the partial reply and
    // (applyDone only wedges a still-riding task on a non-deliberate exit)
    // leaves the new status as-is. A pace (`paced`, stored as `riding`) is only
    // the interrupt: the closed ride is what serves the task back as paced.
    let runId: string | undefined
    let paceRefused: string | undefined
    let changedStatusAt: string | undefined
    let changedStatusTitle: string | undefined

    // Route the write through mutateTask — a fresh read immediately before the
    // atomic rename — so it can't clobber the streaming reducer's concurrent
    // writes. The same reason `ride` does, and load-bearing now that a wedge
    // can arrive mid-run.
    await mutateTask(file, (t) => {
      if (
        body.status === 'paced' &&
        principal.kind === 'task' &&
        (t.status === 'landed' || t.status === 'wedged')
      ) {
        paceRefused = t.status
        return
      }
      runId = t.runId
      if (typeof body.title === 'string' && body.title.trim()) {
        const next = body.title.trim()
        // The user named it themselves, so drop any pending retry — their name
        // stands and shouldn't be overwritten on the next wakeup.
        delete t.titlePending
        // A user rename; record it (snapshotting the new name) when it actually
        // changes the title. The initial generated name goes through setTitle,
        // which amends the launch event instead — so it never lands here.
        if (next !== t.title) {
          pushEventItem(t, { eventKind: 'renamed', title: next }, new Date().toISOString())
          t.updatedAt = new Date().toISOString()
        }
        t.title = next
      }
      if (typeof body.status === 'string') {
        const at = new Date().toISOString()
        // Normalize to the collapsed stored vocabulary: the UI's Un-wedge and
        // Un-land actions (and any client) PATCH `paced`, but idle is a derived
        // presentation of a `riding` task with no open ride, so store `riding`.
        // publicTask serves `paced` back. wedged/landed store as sent.
        const next = body.status === 'paced' ? 'riding' : body.status
        // A manual land/resume supersedes any open ask; a fresh wedge keeps it.
        // Both fall out of the crossing itself — recordStatusTransition settles
        // open asks on every crossing but the one into `wedged`.
        recordStatusTransition(t, next, at, hookBy(principal, project.slug, id))
        if (next !== t.status) {
          t.updatedAt = at
          changedStatusAt = at
          changedStatusTitle = t.title
        }
        t.status = next
      }
      noteHumanContact(t, principal, new Date().toISOString())
    })

    if (paceRefused)
      return c.json({ error: `cannot pace a ${paceRefused} task` }, 409)

    if (changedStatusAt && typeof body.status === 'string') {
      const sameProjectActor =
        principal.kind === 'task' && principal.slug === project.slug
      await recordPrincipalTaskAction(
        principal,
        project,
        {
          action: 'status',
          target: {
            id,
            projectSlug: project.slug,
            ...(sameProjectActor && changedStatusTitle && changedStatusTitle !== '…'
              ? { title: changedStatusTitle }
              : {}),
          },
          toStatus: body.status,
        },
        changedStatusAt,
      )
    }

    if (typeof body.status === 'string' && !selfInitiated && runId)
      await interruptRun(project, id, runId)
    if (changedStatusAt && body.status === 'landed') {
      void releaseCheckoutIfAtRest(project.slug, id)
      void endManagedTasks(project, id)
    }

    const updated = await readTask(project.dataDir, id)
    return c.json(publicTask(updated ?? task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Launch a scheduled task immediately, ahead of its scheduled time (the UI's
// "launch" button on a scheduled task — paced, or wedged on a deferred
// session-limit retry). Clears the schedule, records the "launched" event (and
// the un-wedge, if it was wedged), and drives the queued opening message.
app.post('/api/:project/tasks/:id/launch', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const principal = c.get('principal')
    if (principal.kind !== 'ui')
      return c.json({ error: 'only the browser may launch a scheduled task early' }, 403)
    const launched = await launchTask(project, id, hookBy(principal, project.slug, id), {
      kind: 'manual',
    })
    if (!launched)
      return c.json({ error: 'task is not scheduled' }, 409)
    // Pressing Launch is human contact, so it resets the hook action bound.
    await mutateTask(path.join(project.dataDir, `${id}.json`), (t) => {
      noteHumanContact(t, principal, new Date().toISOString())
    }).catch(() => {})
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    return c.json(publicTask(task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Schedule a ride so the task rides again when a trigger fires (`lander ride`).
// Mirrors a deferred `new`: it sets scheduledFor and/or waitingFor and records a
// `scheduled` or `awaiting` event, so the scheduler relaunches it on whichever
// trigger fires first. Unlike `new`, the task has already run, so launchTask
// wakes the agent with a generated resume prompt naming the trigger that fired
// (resumePrompt) rather than a queued opening message. Called by the in-task CLI
// while the agent's turn is in flight, so it goes through mutateTask to avoid
// clobbering the concurrent streaming writes.
//
// `{ clear: true }` (`lander ride --clear`) is the inverse: it drops whatever
// triggers a prior ride (or deferred `new`) set, taking no trigger of its own.
// The case: a ride another task's message left scheduled, or an await a user's
// message left, that the task no longer wants. We only drop the triggers —
// never touch status, and record no event (the past `scheduled`/`awaiting`
// event stands as history of the ride that was scheduled). Idempotent: clearing
// nothing succeeds and reports `cleared: false`.
app.post('/api/:project/tasks/:id/ride', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    const principal = c.get('principal')
    if (principal.kind !== 'ui' && !isSelfPrincipal(principal, project, id))
      return c.json(
        { error: 'only the task itself or the browser may change its ride schedule' },
        403,
      )

    const body = await c.req.json<{
      date?: unknown
      time?: unknown
      after?: unknown
      clear?: unknown
      watch?: unknown
    }>()

    if (body.clear) {
      if (
        body.date != null ||
        body.time != null ||
        body.after != null ||
        body.watch != null
      )
        return c.json(
          { error: 'clear takes no trigger (--date/--time/--after/--watch)' },
          400,
        )
      let cleared = false
      await mutateTask(file, (t) => {
        cleared = hasPendingTrigger(t)
        if (!cleared) return
        clearPendingTriggers(t)
        t.updatedAt = new Date().toISOString()
      })
      const task = await readTask(project.dataDir, id)
      if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
      return c.json({ ...publicTask(task), cleared })
    }

    if (body.watch != null) {
      if (body.date != null || body.time != null || body.after != null)
        return c.json(
          { error: '--watch combines with no other trigger (--date/--time/--after)' },
          400,
        )
      const watch = parseWatchBody(body.watch)
      if ('error' in watch) return c.json({ error: watch.error }, 400)
      const refusal = await watcherRefusal(WATCHERS_FILE, watch.watcher)
      if (refusal) return c.json({ error: refusal.message }, 400)
      const task = await readTask(project.dataDir, id)
      if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
      // The first run happens now, outside the task's lock, so the arming turn's
      // streamed updates don't queue behind a watcher that takes its whole budget.
      const res = await watcherRunRequest(project, id, task, watch)
      if (!res.ok || !res.outcome)
        return c.json({ error: `could not run ${watch.watcher}: ${res.error}` }, 503)
      const outcome = res.outcome
      if (outcome.kind === 'error')
        return c.json({ error: outcome.error }, outcome.permanent ? 400 : 503)
      const armedAt = new Date().toISOString()
      let landed = false
      await mutateTask(file, (t) => {
        // Landed while the watcher ran: arming now would revive it.
        landed = t.status === 'landed' && task.status !== 'landed'
        if (landed) return
        saveWatchState(t, watch, outcome.state)
        clearPendingTriggers(t)
        if (outcome.kind === 'fired') return
        recordStatusTransition(t, 'riding', armedAt, hookBy(principal, project.slug, id))
        noteHumanContact(t, principal, armedAt)
        t.watch = { ...watch, armedAt, lastRunAt: armedAt }
        t.status = 'riding'
        t.updatedAt = armedAt
      })
      if (landed) return c.json({ error: 'the task landed; no watch armed' }, 409)
      const armed = await readTask(project.dataDir, id)
      if (!armed) return c.json({ error: await noSuchTask(project, id) }, 404)
      return c.json(
        outcome.kind === 'fired'
          ? { ...publicTask(armed), fired: true, message: outcome.message }
          : publicTask(armed),
      )
    }

    const sched = resolveSchedule(body)
    if ('error' in sched) return c.json({ error: sched.error }, 400)
    const awaited = await resolveAfter(project, body.after, id)
    if ('error' in awaited) return c.json({ error: awaited.error }, 400)
    const scheduledFor = sched.scheduledFor ?? undefined
    const waitingFor = awaited.waitFor.length ? awaited.waitFor : undefined
    if (!scheduledFor && !waitingFor)
      return c.json(
        { error: 'a time (--date/--time) or condition (--after) is required' },
        400,
      )
    // Snapshot the awaited tasks for the event's links before entering the
    // mutation (the readTask calls are async).
    const awaiting = waitingFor
      ? await describeAwaited(project, waitingFor)
      : undefined

    const at = new Date().toISOString()
    await mutateTask(file, (t) => {
      // Record leaving any notable status (wedged/landed); paced is a derived,
      // quiet presentation, so for the common riding→paced this is a no-op.
      recordStatusTransition(t, 'riding', at, hookBy(principal, project.slug, id))
      noteHumanContact(t, principal, at)
      // Replace any prior triggers so re-arming doesn't leave a stale one armed.
      clearPendingTriggers(t)
      if (scheduledFor) t.scheduledFor = scheduledFor
      if (waitingFor) t.waitingFor = waitingFor
      // An await condition is what's shown (with its links) even alongside a time
      // fallback; a pure time wakeup keeps the scheduled event.
      pushEventItem(
        t,
        waitingFor
          ? { eventKind: 'awaiting', title: t.title, awaiting }
          : { eventKind: 'scheduled', title: t.title, scheduledFor },
        at,
      )
      // Stored status collapses to `riding`; publicTask serves `paced`
      // (decorated with the scheduledFor/waitingFor set above) since no ride is
      // open. The daemon-driven turn, if one is still streaming, closes its ride
      // on `done`, at which point the rest presentation takes over cleanly.
      t.status = 'riding'
      t.updatedAt = at
    })
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    return c.json(publicTask(task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Relaunch the current task under a fresh provider session, keeping the same
// task id (`lander relaunch`). A task's provider session lives entirely in
// `task.sessionId`, decoupled from the task id: the daemon starts a new session
// whenever it's handed a turn with no `sessionId` (and resumes the same one
// otherwise), so "relaunch under a new session" is just "clear sessionId, then
// drive the next turn" — the session is created lazily on the delivering turn,
// never pre-allocated.
//
// Immediate (no trigger): seal the session now and queue `message` for the next
// turn (applyRelaunch). Called mid-turn of the old session in the normal path, so
// the in-flight driveTask loop drains the queued message after the current turn's
// `done`; because the session is now sealed, that turn hands the daemon no
// session and a fresh one is minted. The old turn is never interrupted — only
// next-turn state is touched — so it keeps streaming into its old reply until
// `done`, the 'relaunched' event renders as the divider, and the queued message
// is dimmed until the new session reads it.
//
// Scheduled (`--date`/`--time`/`--after`): seal AT the trigger, not now. Stash a
// relaunch-flagged scheduled message (armScheduledRelaunch); the old session
// stays live until the trigger, so pre-trigger interim messages resume it, and
// deliverScheduledMessages seals + drives when it fires. We don't set task-level
// `scheduledFor` (that would block delivery and could double-fire launchTask) —
// the message's own trigger drives it.
//
// `{ clear: true }` drops a pending scheduled relaunch (the relaunch-flagged
// scheduled messages); it leaves the armed 'relaunched' event as history, like
// `ride --clear` leaves its 'scheduled' event. Only the task itself or the UI may
// relaunch — a task relaunches its own session.
app.post('/api/:project/tasks/:id/relaunch', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    const principal = c.get('principal')
    if (
      principal.kind !== 'ui' &&
      !isSelfPrincipal(principal, project, id)
    )
      return c.json({ error: 'only the task itself may relaunch its session' }, 403)

    const body = await c.req.json<{
      message?: unknown
      date?: unknown
      time?: unknown
      after?: unknown
      interval?: unknown
      repeatCount?: unknown
      repeatUntil?: unknown
      clear?: unknown
      flow?: unknown
    }>()

    // Drop a pending scheduled relaunch armed earlier — the analog of `ride
    // --clear`. Removes only the relaunch-flagged scheduled messages (an ordinary
    // `lander send` deferral is untouched); idempotent, reporting whether anything
    // was disarmed.
    if (body.clear) {
      if (body.date != null || body.time != null || body.after != null)
        return c.json(
          { error: 'clear takes no trigger (--date/--time/--after)' },
          400,
        )
      let cleared = false
      await mutateTask(file, (t) => {
        const pending = t.scheduledMessages ?? []
        const rest = pending.filter((m) => !m.relaunch)
        cleared = rest.length !== pending.length
        if (!cleared) return
        if (rest.length) t.scheduledMessages = rest
        else delete t.scheduledMessages
        t.updatedAt = new Date().toISOString()
      })
      const task = await readTask(project.dataDir, id)
      if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
      return c.json({ ...publicTask(task), cleared })
    }

    const rawMessage = typeof body.message === 'string' ? body.message : ''
    if (!rawMessage.trim()) return c.json({ error: 'message is required' }, 400)

    // A `--date`/`--time` and/or `--after` relaunch defers the seal to the
    // trigger; absent all, seal now. Mirror `lander send`'s trigger resolution.
    const sched = resolveSchedule(body)
    if ('error' in sched) return c.json({ error: sched.error }, 400)
    const awaited = await resolveAfter(project, body.after)
    if ('error' in awaited) return c.json({ error: awaited.error }, 400)
    // `--interval` (with an optional `--repeat-count`/`--repeat-until` bound) makes
    // the relaunch repeat: each occurrence arms the next one `interval` minutes
    // later. Absent `--interval` it's a one-shot, as before.
    const rep = resolveRepeat(body)
    if ('error' in rep) return c.json({ error: rep.error }, 400)
    const deliverAt = sched.scheduledFor ?? undefined
    const waitFor = awaited.waitFor.length ? awaited.waitFor : undefined
    const repeat = rep.repeat ?? undefined
    // `--flow` moves the fresh session onto another flow, checked as a new
    // task's flow is.
    let flow: string | undefined
    if (body.flow != null) {
      const resolved = resolveNewTaskFlow(project.slug, body.flow)
      if ('error' in resolved) return c.json({ error: resolved.error }, 400)
      flow = resolved.flow
    }

    const at = new Date().toISOString()

    if (deliverAt || waitFor) {
      // Scheduled (B): arm a relaunch-flagged scheduled message; the session is
      // sealed by deliverScheduledMessages when the trigger fires, not now. A
      // repeat spec rides along and re-arms the next occurrence on each delivery.
      await mutateTask(file, (t) => {
        armScheduledRelaunch(t, { text: rawMessage, deliverAt, waitFor, repeat, flow }, at)
      })
      const armed = await readTask(project.dataDir, id)
      if (!armed) return c.json({ error: await noSuchTask(project, id) }, 404)
      return c.json(publicTask(armed))
    }

    // Immediate (A): seal now and queue the message for the fresh session. A
    // repeat spec arms the first successor off this delivery.
    let relaunchClaimed = false
    await mutateTask(file, (t) => {
      applyRelaunch(t, rawMessage, at, hookBy(principal, project.slug, id), {
        repeat,
        flow,
      })
      noteHumanContact(t, principal, at)
      // Same as /messages: the crossing inside applyRelaunch covers a
      // wedged/landed task, and this covers the advisory ask on a task that was
      // riding all along, where there's no crossing to carry the rule.
      withdrawOpenAsks(t)
    }, () => {
      relaunchClaimed = claimTaskRun(project, id)
    })
    // The normal path is a mid-turn call, where the pair-keyed running claim exists:
    // the in-flight drainer picks up the queued message and the sealed session
    // mints a fresh one. If nothing is running (e.g. relaunching a rested/landed
    // task), start a drainer now.
    if (relaunchClaimed) void driveClaimedTask(project, id)

    const updated = await readTask(project.dataDir, id)
    if (!updated) return c.json({ error: await noSuchTask(project, id) }, 404)
    return c.json(publicTask(updated))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Whether a path is the project root or lives under it (a subdir, or a worktree
// inside it). Used to bound the recorded cwd so a wandered `/tmp` or
// sibling-repo path is never persisted.
function isUnderRoot(root: string, p: string): boolean {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The session's working directory at the end of a turn, posted by Claude's Stop
// hook via `lander record-cwd` — see Task.cwd for what reads it. A bare cwd
// write isn't a turn boundary, so it doesn't bump updatedAt or emit an event —
// it's invisible to the sort order and the timeline.
app.post('/api/:project/tasks/:id/cwd', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    const principal = c.get('principal')
    if (
      principal.kind !== 'ui' &&
      !isSelfPrincipal(principal, project, id)
    )
      return c.json({ error: 'only the task itself may record its cwd' }, 403)

    const body = await c.req.json<{ cwd?: unknown }>()
    if (typeof body.cwd !== 'string' || !body.cwd)
      return c.json({ error: 'cwd is required' }, 400)
    const cwd = body.cwd
    // An independent server-side bound: only persist a cwd under the project root
    // (the root itself, a subdir, or a worktree inside it). A wandered `/tmp` or
    // sibling-repo cwd is dropped, so it can
    // never become the next turn's launch dir regardless of adapter. The daemon's
    // launch-at-root already neutralizes the practical harm for Claude; this caps
    // Codex's resume-from-recorded-cwd (and its one cross-repo gitCommonDir edge).
    if (!isUnderRoot(project.path, cwd))
      return c.json({ error: 'cwd must be under the project root' }, 400)

    await mutateTask(file, (t) => {
      // A relaunch into another flow drops the old flow's cwd, and the run it
      // sealed reports its own cwd once more as it finishes.
      const sealed = isSealedRun(t, t.runId)
        ? t.rides?.find((r) => r.id === t.runId)
        : undefined
      if (sealed?.flow && sealed.flow !== taskFlow(t)) return
      t.cwd = cwd
    })
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    return c.json(publicTask(task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

async function moveTask(
  project: Project,
  id: string,
  archived: boolean,
): Promise<{ moved: Task } | { refused: 'missing' | 'conflict' | 'riding' }> {
  const fromDir = archived ? project.dataDir : project.archiveDir
  const toDir = archived ? project.archiveDir : project.dataDir
  return withMutationLock(taskKey(project.slug, id), async () => {
    const task = await readTask(fromDir, id)
    if (!task) return { refused: 'missing' }
    await mkdir(toDir, { recursive: true })
    if ((await readdir(toDir)).includes(`${id}.json`)) return { refused: 'conflict' }
    // A live run can't be archived: the reducer must keep writing to it. Keyed
    // on the run, not stored status — under the collapse an idle "paced" task
    // stores `riding` too, and it must stay archivable.
    if (archived && hasLiveRun(project.slug, id, task)) return { refused: 'riding' }
    // Neither sweep reads archived/, so pending hook fires would wait there
    // until a restore delivered them long after the event.
    if (archived && task.pendingHooks) {
      delete task.pendingHooks
      await writeTask(path.join(fromDir, `${id}.json`), task)
    }
    await rename(path.join(fromDir, `${id}.json`), path.join(toDir, `${id}.json`))
    taskLinkIndex.observeMove(project, id, task, archived)
    return { moved: task }
  })
}

// Archive or restore a task by moving its JSON between the project's tasks/ and
// archived/ dirs. Archiving takes a (non-riding) task out of the list and out of
// the scheduler's and recovery's view — both of which scan only tasks/ — so an
// archived task is inert; restoring (`{ archived: false }`) moves it back. A
// riding task can't be archived: it has a live run the reducer must keep
// reattaching to, so the caller has to let its turn finish first.
//
// A task's managed tasks, and theirs, move with it, and the UI and other tasks
// can't move one by itself. A task may archive or restore only the tasks it
// launched.
app.post('/api/:project/tasks/:id/archive', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const body = await c.req
      .json<{ archived?: unknown }>()
      .catch(() => ({}) as { archived?: unknown })
    const archived = body.archived !== false // default: archive
    const fromDir = archived ? project.dataDir : project.archiveDir
    const missing = async () =>
      c.json(
        {
          error: archived
            ? await noSuchTask(project, id)
            : `no archived task ${id} in this project`,
        },
        404,
      )
    const task = await readTask(fromDir, id)
    if (!task) return missing()
    const verb = archived ? 'archive' : 'restore'
    if (task.managed && task.spawnedBy)
      return c.json(
        {
          error: `task ${id} is managed by task ${task.spawnedBy}, so it is ${verb}d along with that task`,
        },
        409,
      )
    const principal = c.get('principal')
    if (principal.kind === 'task' && !(await launchedBy(task, principal)))
      return c.json({ error: `a task may only ${verb} tasks it launched` }, 403)

    const descendants = await managedDescendants(fromDir, id)
    if (archived && hasLiveRun(project.slug, id, task))
      return c.json({ error: 'cannot archive a task while it is riding' }, 409)
    const key = taskKey(project.slug, id)
    if (archived) archiving.add(key)
    try {
      // Refused before anything moves, since moving a task back doesn't bring
      // back the hook fires archiving it dropped.
      if (archived) {
        const riding = async () => {
          for (const child of descendants) {
            const t = await readTask(fromDir, child)
            if (t && hasLiveRun(project.slug, child, t)) return { child }
          }
        }
        // Its managed tasks' runs stop, as when it lands. A task stays in
        // `running` a moment after its ride closes, so wait on that too.
        let busy = await riding()
        if (busy) {
          let sent = false
          for (const child of descendants) {
            const runId = (await readTask(fromDir, child))?.runId
            if (runId) sent = sendToDaemon({ type: 'interrupt', runId }) || sent
          }
          const deadline = Date.now() + 3000
          while (sent && busy && Date.now() < deadline) {
            await sleep(50)
            busy = await riding()
          }
        }
        if (busy)
          return c.json(
            { error: `cannot archive a task while task ${busy.child}, which it manages, is still riding` },
            409,
          )
      }
      const moved: string[] = []
      let refusal: { of: string; reason: 'missing' | 'conflict' | 'riding' } | undefined
      let movedTask: Task | undefined
      for (const each of [...descendants, id]) {
        const result = await moveTask(project, each, archived)
        if ('moved' in result) {
          moved.push(each)
          if (each === id) movedTask = result.moved
        } else if (each === id || result.refused !== 'missing') {
          // A missing descendant was already moved by a request for the same family.
          refusal = { of: each, reason: result.refused }
          break
        }
      }
      if (refusal) {
        for (const back of moved) await moveTask(project, back, !archived)
        if (refusal.reason === 'missing') return missing()
        const child = refusal.of === id ? undefined : `task ${refusal.of}, which it manages,`
        if (refusal.reason === 'conflict')
          return c.json({ error: `${child ?? 'task'} already exists in destination pool` }, 409)
        return c.json({ error: `cannot archive a task while ${child ?? 'it'} is riding` }, 409)
      }
      if (archived)
        for (const one of moved) void releaseCheckoutIfAtRest(project.slug, one)
      return c.json(publicTask({ ...movedTask!, archived }))
    } finally {
      archiving.delete(key)
    }
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

app.get('/api/:project/tasks/:id/app', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const result = await requestAppStatus({ project: project.slug, taskId: id })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ app: result.app ?? null })
})

app.get('/api/:project/tasks/:id/app/log', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  if ((await resolvePrincipal(c.req)).kind !== 'ui')
    return c.json({ error: 'only the browser may read an app log' }, 403)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const result = await requestAppLog({ project: project.slug, taskId: id })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ text: result.text ?? '' })
})

app.post('/api/:project/tasks/:id/app/:action', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'only the browser may control an app' }, 403)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const action = c.req.param('action')
  if (action === 'touch') {
    touchApp(project.slug, id, 'activity')
    return c.body(null, 204)
  }
  if (action !== 'start' && action !== 'stop' && action !== 'restart')
    return c.json({ error: 'unknown app action' }, 404)
  if (action !== 'stop') {
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    if (task.status === 'landed') return c.json({ error: 'task has landed' }, 409)
  }
  const result = await requestAppAction({ project: project.slug, taskId: id, action })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ app: result.app ?? null })
})

// Re-title a task from its conversation (its user messages — see below). Unlike
// the background generation at creation time, this blocks and returns the updated
// task so the UI can show the new title immediately.
app.post('/api/:project/tasks/:id/retitle', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)

    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)

    // Title from the user's own messages only. The goal lives in what the user
    // asked for; the assistant's replies are execution detail that dominates the
    // transcript by volume and pulls titles off-goal and over-length.
    const goal = userItems(task)
      .map((m) => m.text)
      .join('\n\n')
    const next = await generateTitle(project.path, goal)
    // Generation failed — keep the current title rather than blanking it.
    if (!next) return c.json(publicTask(task))
    // Apply through mutateTask (a fresh read under the per-file lock) so the
    // slow generateTitle above didn't read a task that a concurrent run has
    // since written — the rename would otherwise clobber that streamed update.
    await mutateTask(file, (t) => {
      // This deliberate naming settles the title, so a pending retry from an
      // earlier failure shouldn't fire on the next wakeup and overwrite it.
      delete t.titlePending
      // A deliberate re-title (the "suggest a title" button), so record it as a
      // rename — unlike the automatic first naming, which amends the launch event.
      if (next !== t.title) {
        pushEventItem(t, { eventKind: 'renamed', title: next }, new Date().toISOString())
        t.updatedAt = new Date().toISOString()
      }
      t.title = next
    })
    const updated = await readTask(project.dataDir, id)
    return c.json(publicTask(updated ?? task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// A hook's nudge: append a finding to the target and drive a turn, without the
// side effects an ordinary message delivery carries.
//
// It shares this route rather than getting one of its own, because the shared
// core — append, queue, drive — is the whole of what a nudge does, and a parallel
// route is how two paths drift. What differs is small and each difference is
// deliberate:
//
//   - the item is `role: 'hook'`, not `role: 'user'` (see MessageItem);
//   - the wakeup is NOT disarmed, because for a paced supervised target that
//     wakeup is what would have woken it anyway;
//   - an open ask is NOT withdrawn, so an advisory question survives a nudge;
//   - `t.retry` is not touched — unreachable anyway, since a task holding one is
//     wedged and a wedged target is refused below.
//
// The status crossing is a parameter rather than a suppression: a paced target
// stores `riding`, so recordStatusTransition returns early and there is nothing
// to suppress; a landed one crosses `unlanded`, which is wanted.
async function nudgeFromHook(
  c: Context,
  project: Project,
  id: string,
  file: string,
  token: string,
  rawMessage: string,
  rawKey: unknown,
): Promise<Response> {
  const cred = hookCredentialFor(token, project.slug)
  // Scoped to one target as well as one project: a credential minted for one
  // task cannot act on another.
  if (!cred || cred.target !== id)
    return c.json(
      { ok: false, error: 'unknown or expired hook credential', reason: 'credential-unknown' },
      401,
    )
  const key = typeof rawKey === 'string' && rawKey ? rawKey : ''
  if (!key) return c.json({ ok: false, error: 'key is required' }, 400)

  const now = new Date().toISOString()
  // Attribution is composed here, from the credential, so a body cannot forge
  // it. The same string goes in the item and on the queue: a prompt has no
  // roles, so the agent learns who spoke only from the text.
  const message = `From hook ${cred.name}:\n\n${rawMessage}`

  let deduped = false
  let claimed = false
  try {
    await mutateTask(file, (t) => {
      // Every refusal BEFORE the bound, so a refused action never spends one of
      // three slots. Inside the lock, because the route's earlier read is
      // outside mutateTask's per-file chain and a target that wedges in between
      // would otherwise be nudged anyway.
      //
      // A wedged task is holding a question for its human — `lander wedge
      // --option`, or the platform's retry ask — and the `unwedged` crossing
      // would withdraw it. Refusing is not the loss it looks like: hooks.md §2
      // already excludes retry-after-usage-limit from hooks, and a nudge there
      // would orphan the `task.retry` stash that the retry exists to re-send.
      // A replay of an action already delivered, ahead of every refusal: it
      // happened, so "done" is the truthful answer however the target has moved
      // since.
      if (hookActionTaken(t, { hook: cred.path, fireId: cred.fireId, key })) {
        deduped = true
        return
      }
      // A held fire can outlive the state it was recorded against; nudging then
      // carries a finding about work the target has already moved past.
      if (!freshHookFire(t, cred.fireId)) throw new HookRefusal('stale')
      if (t.status === 'wedged') throw new HookRefusal('wedged')

      const accepted = acceptHookAction(t, {
        hook: cred.path,
        fireId: cred.fireId,
        key,
        kind: 'nudge',
        at: now,
      })
      if (!accepted.ok) throw new HookRefusal(accepted.reason)
      if (accepted.deduped) {
        deduped = true
        return
      }

      // A hair before the message, so the timeline shows the revival ahead of
      // what caused it. `by: 'hook'` literally, not via hookBy: that maps a
      // Principal, and a hook request resolves `anon` → `system`, which would
      // file the fire under a directory no hook selector names.
      recordStatusTransition(
        t,
        'riding',
        new Date(Date.parse(now) - 1).toISOString(),
        'hook',
        cred.path,
      )
      pushHookMessageItem(t, message, {
        hook: cred.name,
        path: cred.path,
        fireId: cred.fireId,
      }, now)
      t.updatedAt = now
      t.queued = [...(t.queued ?? []), message]
      // recordStatusTransition deliberately does not assign status. Without this
      // a nudged landed task would ride while stored `landed`, be served
      // `landed`, and cross `unlanded` again on the next nudge.
      t.status = 'riding'
    }, () => {
      if (!deduped) claimed = claimTaskRun(project, id)
    })
  } catch (e) {
    // Only a refusal is an answer; anything else — a missing or corrupt task
    // file, which rejects from the same call — is a fault, and reporting it to
    // the body as `bound` would be a lie.
    // The refusal carries its own prose, because the host reports it verbatim
    // and must not have to know the bound's value — which would mean importing
    // the server's task module into a process spawned fresh for every fire.
    if (e instanceof HookRefusal)
      return c.json({ ok: false, reason: e.reason, error: e.message }, 403)
    throw e
  }

  if (claimed) void driveClaimedTask(project, id)
  return c.json({ ok: true, ...(deduped ? { deduped: true } : {}) })
}

const composed = createComposedStore()

app.post('/api/:project/tasks/:id/composed', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const body = await c.req.json<{ message?: unknown; managed?: unknown }>()
  const message = typeof body.message === 'string' ? body.message : ''
  if (!message.trim()) return c.json({ error: 'message is required' }, 400)
  const draft: ComposedMessage =
    body.managed === true ? { message, managed: true } : { message }
  return c.json({ id: composed.put(project.slug, id, draft) }, 201)
})

app.get('/api/:project/tasks/:id/composed/:draft', (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  const id = c.req.param('id')
  if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
  const draft = composed.get(project.slug, id, c.req.param('draft'))
  if (draft === undefined)
    return c.json({ error: 'no such composed message; compose it again' }, 404)
  return c.json(draft)
})

app.post('/api/:project/tasks/:id/messages', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)

    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)

    const body = await c.req.json<{
      message?: unknown
      date?: unknown
      time?: unknown
      after?: unknown
      attachments?: unknown
      key?: unknown
      await?: unknown
    }>()
    const rawMessage = typeof body.message === 'string' ? body.message : ''
    if (!rawMessage.trim()) return c.json({ error: 'message is required' }, 400)

    // The nudge. A request carrying a hook token IS a hook request — resolved
    // here rather than treated as a browser/task message. An expired credential
    // must not change who the record says spoke.
    const hookToken = c.req.header('x-lander-hook-token')
    if (hookToken !== undefined)
      return nudgeFromHook(c, project, id, file, hookToken, rawMessage, body.key)
    if (c.get('principal').kind === 'ui') touchApp(project.slug, id, 'activity')

    // A task may only message tasks in its own project (the human, via the UI
    // token, may message any). The `lander send` CLI always targets the caller's
    // own project, so this just enforces that server-side.
    const principal = c.get('principal')
    if (principal.kind === 'task' && principal.slug !== c.req.param('project'))
      return c.json(
        { error: 'a task may only message tasks in its own project' },
        403,
      )

    // When one task messages another, the message records its sender, so the
    // recipient's agent reads it named ahead of the words (attributedPrompt) and
    // a human reader sees who sent it. A task messaging itself, or the human via
    // the UI, is unattributed.
    const from =
      principal.kind === 'task' && principal.id !== id
        ? { task: principal.id, via: 'send' as const }
        : undefined
    // `--await` wakes the sender, so it applies only where there is a sending
    // task to wake — ignored, like `launch --await`, for the human and for a
    // task messaging itself.
    const notify = body.await === true && !!from
    const message = rawMessage

    // What an action record echoes back on the sender: their own words — the
    // actor's timeline already knows who it is.
    const sentText = actionText(rawMessage)

    // A `--date`/`--time` and/or `--after` send defers delivery; absent all,
    // deliver now.
    const sched = resolveSchedule(body)
    if ('error' in sched) return c.json({ error: sched.error }, 400)
    const awaited = await resolveAfter(project, body.after)
    if ('error' in awaited) return c.json({ error: awaited.error }, 400)
    const attached = await resolveAttachments(project, body.attachments)
    if ('error' in attached) return c.json({ error: attached.error }, 400)
    const attachments = attached.attachments.length
      ? attached.attachments
      : undefined
    const deliverAt = sched.scheduledFor ?? undefined
    const waitFor = awaited.waitFor.length ? awaited.waitFor : undefined

    if (deliverAt || waitFor) {
      // Stash on the recipient; the scheduler delivers and drives it when the
      // trigger fires (the due time or all awaited tasks landing, whichever
      // first). Don't touch status or queue now — the recipient may be waiting
      // (or even landed) until then. mutateTask avoids clobbering a concurrent
      // run. Any attachments ride along until delivery (see applyDueMessages).
      let targetTitle = task.title
      await mutateTask(file, (t) => {
        targetTitle = t.title
        ;(t.scheduledMessages ??= []).push({
          text: message,
          deliverAt,
          waitFor,
          ...(attachments ? { attachments } : {}),
          ...(from ? { from } : {}),
          ...(notify ? { notify: true as const } : {}),
        })
      })
      const actionAt = new Date().toISOString()
      const trigger = waitFor
        ? {
            kind: 'awaiting' as const,
            tasks: waitFor.map((waitId) => ({
              id: waitId,
              projectSlug: project.slug,
            })),
            ...(deliverAt ? { scheduledFor: deliverAt } : {}),
          }
        : { kind: 'scheduled' as const, scheduledFor: deliverAt! }
      await recordPrincipalTaskAction(
        principal,
        project,
        {
          action: 'message',
          target: {
            id,
            projectSlug: project.slug,
            ...(targetTitle && targetTitle !== '…' ? { title: targetTitle } : {}),
          },
          trigger,
          ...(sentText ? { text: sentText } : {}),
        },
        actionAt,
      )
      const updated = await readTask(project.dataDir, id)
      return c.json(publicTask(updated ?? task))
    }

    const now = new Date().toISOString()
    // Through mutateTask (fresh read under the per-file lock) so queueing the
    // message can't clobber a run that's streaming into the same task — the
    // comment below notes a run may already be in flight.
    let claimed = false
    let targetTitle = task.title
    await mutateTask(file, (t) => {
      targetTitle = t.title
      const ownRide = hasOwnScheduledRide(t)
      // Sending revives a wedged or landed (terminal) task — record the
      // "un-wedged"/"un-landed" transition a hair before the message's own
      // timestamp so the timeline shows it ahead of the message that caused it.
      recordStatusTransition(
        t,
        'riding',
        new Date(Date.parse(now) - 1).toISOString(),
        hookBy(principal, project.slug, id),
      )
      noteHumanContact(t, principal, now)
      // A time that holds back queued work goes whoever sent the message: the
      // message does that work now, and the time would only ride it again (a
      // deferred launch would launch twice). Nothing is lost, so the woken turn
      // is not told. A launch the message starts has nothing left to await
      // either; on a task that has run, an `await` is a real dependency on
      // sibling tasks that an unrelated message must not cancel.
      //
      // A ride the task scheduled for itself goes only for the human's message
      // (or the task's own), which has moved the conversation past the moment
      // it was scheduled for; the woken turn is told what it lost. A message
      // from another task leaves it, and the woken turn is reminded of it
      // (scheduledRideOf). The notice is stamped here rather than in
      // recordStatusTransition because the paced case can't ride that funnel:
      // riding↔paced isn't a crossing (both store as `riding`), so it returns
      // early.
      if (!ownRide) {
        delete t.scheduledFor
        if (!t.rides?.length) delete t.waitingFor
      } else if (!from) clearScheduledTime(t)
      pushUserItem(t, message, now, {
        ...(attachments ? { attachments } : {}),
        ...(from ? { from } : {}),
        notify,
      })
      t.updatedAt = now
      // Queue the prompt for the session and go "riding". driveTask clears it to
      // "paced" once the queue drains.
      t.queued = [...(t.queued ?? []), attributedPrompt({ text: message, from })]
      t.status = 'riding'
      // A fresh message is the user's new intent; drop any pending retry so its
      // button doesn't linger over the revived conversation.
      delete t.retry
      // Reviving a wedged/landed task already withdrew its ask on the crossing
      // above. This is for the case with no crossing to ride: an advisory
      // `lander ask` left a question open on a task that never stopped riding,
      // and answering it by just typing instead is the documented way out.
      withdrawOpenAsks(t)
    }, () => {
      claimed = claimTaskRun(project, id)
    })

    // If a run is already in flight it will drain this message when it
    // finishes; otherwise start a drainer to resume the session now.
    if (claimed) void driveClaimedTask(project, id)

    await recordPrincipalTaskAction(
      principal,
      project,
      {
        action: 'message',
        target: {
          id,
          projectSlug: project.slug,
          ...(targetTitle && targetTitle !== '…' ? { title: targetTitle } : {}),
        },
        ...(sentText ? { text: sentText } : {}),
      },
      now,
    )

    const updated = await readTask(project.dataDir, id)
    return c.json(publicTask(updated ?? task))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Raise an ask on a task: a stored question that, when task-blocking, wedges the
// task until it's answered; when advisory (`blocking: 'none'`, `lander ask`) it
// leaves the status alone — the task waits with the question attached, nothing in
// the list. Principal: the task itself (posting its own ask mid-turn —
// self-initiated, so no run interrupt, exactly like `lander wedge`) or the UI
// (mirror the task-attachment gate). Ride-blocking (`ride`) ships in the
// vocabulary but 400s here until its behavior exists.
app.post('/api/:project/tasks/:id/asks', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    const principal = c.get('principal')
    if (
      principal.kind !== 'ui' &&
      !isSelfPrincipal(principal, project, id)
    )
      return c.json({ error: 'only the task itself may raise its asks' }, 403)

    const body = await c.req.json<{
      prompt?: unknown
      form?: unknown
      blocking?: unknown
    }>()
    // Prompt is optional: an agent wedge omits it (its own message is the
    // question). Only the form is required.
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const formError = validateAskForm(body.form)
    if (formError) return c.json({ error: formError }, 400)
    const form = body.form as AskForm
    // Task-blocking (`lander wedge --option`) and advisory (`lander ask`,
    // blocking: 'none') asks are reachable; ride-blocking (long-poll) isn't
    // implemented, so reject rather than store a shape whose behavior doesn't
    // exist yet.
    const blocking = body.blocking ?? 'task'
    if (blocking !== 'task' && blocking !== 'none')
      return c.json(
        { error: `blocking: '${blocking}' is not implemented yet` },
        400,
      )

    let created: Ask | undefined
    await mutateTask(file, (t) => {
      const at = new Date().toISOString()
      const askId = nextAskId(t, Date.now())
      // The last ask raised in a turn wins: a fresh ask supersedes any still open
      // (the agent has no way to withdraw one to revise it). This also keeps the
      // "at most one open ask" invariant the UI relies on. Mint the id first —
      // withdrawing doesn't change the ask count, so the seq stays correct.
      withdrawOpenAsks(t)
      // A task-blocking ask wedges the task in the same write, recording the
      // crossing so it surfaces in the timeline (decision 2). driveTask's finally
      // only demotes riding→paced, so a wedge set here survives a self-post. A
      // `none` ask leaves the status untouched — the task waits, nothing in the
      // list — and only the create endpoint ever wedges, never un-wedges.
      if (blocking === 'task') {
        recordStatusTransition(t, 'wedged', at, hookBy(principal, project.slug, id))
        t.status = 'wedged'
      }
      t.updatedAt = at
      // Agent-raised asks anchor to the ride that raised them, so the form
      // renders as that turn's footer. Raised with no ride in flight (e.g. by
      // the UI principal), the ask stands alone in the timeline instead.
      const rideId = openRide(t)?.id
      created = wireAsk(
        createAsk(t, {
          id: askId,
          ...(prompt ? { prompt } : {}),
          form,
          blocking,
          ...(rideId ? { rideId } : {}),
          at,
        }),
      )
    })
    return c.json({ ask: created }, 201)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Answer an ask (UI principal only — answering re-drives the session). Stamps the answer and un-wedges: a chosen option carrying a future
// `at` stays wedged and schedules the delivery for then (via scheduledFor, drained
// by launchTask — exactly the deferred-retry path); otherwise the task goes riding
// now and the answer is delivered as a visible user message. An `origin: 'retry'`
// ask delivers nothing of its own — the retry recovery, or a relaunch, composes
// the turn.
app.post('/api/:project/tasks/:id/asks/:askId/answer', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const askId = c.req.param('askId')
    const file = path.join(project.dataDir, `${id}.json`)
    if (!(await readTask(project.dataDir, id)))
      return c.json({ error: await noSuchTask(project, id) }, 404)

    if (c.get('principal').kind !== 'ui')
      return c.json({ error: 'not authorized to answer' }, 403)

    const body = await c.req.json<{ optionId?: unknown; text?: unknown }>()
    const optionId = typeof body.optionId === 'string' ? body.optionId : undefined
    const text = typeof body.text === 'string' ? body.text : undefined

    const now = new Date().toISOString()
    const before = new Date(Date.parse(now) - 1).toISOString()
    let fail: { error: string; status: 404 | 409 | 400 } | undefined
    let defer = false
    let claimed = false
    await mutateTask(file, (t) => {
      // An open retry ask's relaunch option names a flow that has to still be
      // provided now, not just when the ask was raised.
      const target = askItems(t).find((a) => a.id === askId)
      let relaunch =
        target?.origin === 'retry' && target.state === 'open'
          ? relaunchRetryOf(optionId)
          : undefined
      if (relaunch?.flow) {
        const resolved = resolveNewTaskFlow(project.slug, relaunch.flow)
        if ('error' in resolved) {
          fail = { error: resolved.error, status: 400 }
          return
        }
        relaunch = { flow: resolved.flow }
      }
      const res = answerAsk(t, askId, { optionId, text, at: now })
      if (!res.ok) {
        fail = { error: res.error, status: res.status }
        return
      }
      // UI-only route, so answering an ask is always human contact — and it is
      // the whole of some tasks' human interaction, which is why the bound reset
      // cannot live in `/messages` alone.
      noteHumanContact(t, { kind: 'ui' }, now)
      const ask = res.ask
      const opt = chosenOption(ask)
      const scheduleAt = opt?.at
      defer = !!scheduleAt && Date.parse(scheduleAt) > Date.now()
      // A platform retry ask drives its own turn instead of a generic delivery:
      // retry-now recovers from the `retry` stash immediately (a nudge or the
      // prompts re-sent), retry-at-reset (a future option `at`) schedules that
      // for then, and a relaunch option hands the failed turn to a fresh session.
      if (ask.origin === 'retry') {
        if (relaunch) {
          applyRelaunch(t, relaunchBrief(t.id), now, 'human', relaunch)
          withdrawOpenAsks(t)
        } else applyRetryRecovery(t, { defer, resetsAt: scheduleAt, now, by: 'human' })
        return
      }
      // Deliver the answer as a visible user message so it appears in the
      // re-entry prompt; a plain answer's text is queued for the session.
      const delivery = answerDelivery(ask)
      if (delivery != null) {
        pushUserItem(t, delivery, now)
        t.queued = [...(t.queued ?? []), delivery]
      }
      if (defer && scheduleAt) {
        // Scheduling is not an un-wedge: stay wedged (the moon shows via
        // scheduledFor) until launchTask fires the wakeup and drains the
        // queued delivery — mirrors the deferred retry exactly.
        t.scheduledFor = scheduleAt
        pushEventItem(
          t,
          { eventKind: 'scheduled', title: t.title, scheduledFor: scheduleAt },
          now,
        )
      } else {
        recordStatusTransition(t, 'riding', before, 'human')
        t.status = 'riding'
      }
      t.updatedAt = now
    }, () => {
      if (!fail && !defer) claimed = claimTaskRun(project, id)
    })
    if (fail) return c.json({ error: fail.error }, fail.status)
    if (claimed) void driveClaimedTask(project, id)

    const updated = await readTask(project.dataDir, id)
    return c.json(publicTask(updated ?? (await readTask(project.dataDir, id))!))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Grant a permission rule the agent was blocked on. scope "task" appends it to
// this task's `allow` list; scope "project" asks the daemon to persist it in the
// provider-specific project config. The rule comes from the popup's textarea, so
// the user may have edited it before granting.
app.post('/api/:project/tasks/:id/allow', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    const file = path.join(project.dataDir, `${id}.json`)

    // Granting a tool rule widens what the agent can run, so it's the human's
    // call: only the UI may do it. A task can't self-grant past its sandbox.
    if (c.get('principal').kind !== 'ui')
      return c.json({ error: 'not authorized to grant tool permissions' }, 403)

    const body = await c.req.json<{ rule?: unknown; scope?: unknown }>()
    const rule = typeof body.rule === 'string' ? body.rule.trim() : ''
    const scope = body.scope === 'project' ? 'project' : 'task'
    if (!rule) return c.json({ error: 'rule is required' }, 400)

    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    const grantFlow = taskFlow(task)

    if (scope === 'project') {
      const result = await requestProjectGrant({
        project: project.slug,
        flow: grantFlow,
        rule,
      })
      if (!result.ok)
        return c.json(
          { error: result.error ?? 'project grant failed' },
          (result.status ?? 500) as ContentfulStatusCode,
        )
      // A project-scope grant is human contact too — the rule is persisted
      // outside the task, but the human answering the prompt is the same signal.
      // Best-effort: the grant already succeeded, so a failure to stamp must not
      // fail the request.
      await mutateTask(file, (t) => {
        noteHumanContact(t, { kind: 'ui' }, new Date().toISOString())
      }).catch(() => {})
    } else {
      if (!flowCaps(grantFlow).grants.task) {
        return c.json(
          {
            error: `Task permission grants are not supported for ${grantFlow} tasks.`,
          },
          400,
        )
      }
      try {
        await mutateTask(file, (t) => {
          const allow = (t.allow ??= [])
          if (!allow.includes(rule)) allow.push(rule)
          // Answering a permission prompt is human contact — this route is
          // UI-only, and for some tasks it is the whole of the human's
          // involvement.
          noteHumanContact(t, { kind: 'ui' }, new Date().toISOString())
        })
      } catch {
        return c.json({ error: await noSuchTask(project, id) }, 404)
      }
    }
    return c.json({ ok: true, rule, scope })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Mark a task read up through the given ISO timestamp. Advances `readThrough`
// monotonically — a stale or out-of-order `at` never moves the marker
// backwards — so the browser can fire these freely as the viewer reads. This is
// harmless view-state, so any authenticated caller may update it.
app.post('/api/:project/tasks/:id/seen', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)

    const body = await c.req.json<{ at?: unknown }>()
    const at = typeof body.at === 'string' ? body.at : ''
    if (!at) return c.json({ error: 'at is required' }, 400)

    const updated = await mutateTaskInPools(project, id, (t) => {
        if (!t.readThrough || at > t.readThrough) t.readThrough = at
      })
    if (!updated) return c.json({ error: noTask(id) }, 404)
    return c.json(publicTask(updated))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

// Mark a task unread, re-showing its unseen-update dot in the UI: set
// `readThrough` back to the given `at` (the client picks it — it owns what an
// entry's stamp is), or to "" — read through nothing — when none is given. The
// next /seen call advances the marker forward as the viewer reads. Unlike /seen
// this deliberately moves the marker backwards, so it sets unconditionally.
// Harmless view-state, so any authenticated caller may update it.
app.post('/api/:project/tasks/:id/unread', async (c) => {
  const project = PROJECT_BY_SLUG.get(c.req.param('project'))
  if (!project) return c.json({ error: 'unknown project' }, 404)
  try {
    const id = c.req.param('id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)

    const body = await c.req.json<{ at?: unknown }>().catch(() => ({}))
    const at =
      'at' in body && typeof body.at === 'string' ? body.at : ''
    const updated = await mutateTaskInPools(project, id, (t) => {
        t.readThrough = at
      })
    if (!updated) return c.json({ error: noTask(id) }, 404)
    return c.json(publicTask(updated))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})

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

// Walk every task record in every configured project and apply a one-time
// migration; docs/architecture.md, "Durable data migrations", covers the shape and
// why each part of it is there. `apply` runs under mutateTask because a hot reload
// can fire a migration into a record a turn is streaming into. `prepare` exists
// because that callback is synchronous, so anything the visit must consult has to
// be gathered per project up front.
async function backfillTasks(spec: {
  label: string
  prepare?: (project: Project) => Promise<void>
  needsWork: (task: Task) => boolean
  apply: (task: Task, project: Project) => void
}): Promise<void> {
  let touched = 0
  for (const project of PROJECTS) {
    await spec.prepare?.(project)
    for (const dir of [project.dataDir, project.archiveDir]) {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const file = path.join(dir, name)
        try {
          const task = JSON.parse(await readFile(file, 'utf8')) as Task
          if (!spec.needsWork(task)) continue
          await mutateTask(file, (t) => {
            if (spec.needsWork(t)) spec.apply(t, project)
          })
          touched++
        } catch {
          // skip unreadable/invalid files
        }
      }
    }
  }
  if (touched) console.log(`${spec.label}: migrated ${touched} task(s)`)
}

// Fold every task's artifact records into plain attachments. Reports its totals
// because it drops refs: this rewrites conversation history, and doing that
// silently would be worse than the wart it fixes.
async function backfillArtifactsToAttachments(): Promise<void> {
  let live = new Set<string>()
  let moved = 0
  let dropped = 0
  let surfaced = 0
  await backfillTasks({
    label: 'artifacts→attachments',
    prepare: async (project) => {
      try {
        live = new Set(await readdir(project.attachmentsDir))
      } catch {
        live = new Set()
      }
    },
    needsWork: hasArtifactRecords,
    apply: (t) => {
      const counts = migrateArtifactsToAttachments(t, live)
      moved += counts.moved
      dropped += counts.dropped
      surfaced += counts.surfaced
    },
  })
  if (moved || dropped || surfaced)
    console.log(
      `artifacts→attachments: ${moved} ref(s) moved, ${surfaced} orphaned slot(s) ` +
        `surfaced, ${dropped} ref(s) dropped (blob deleted by a pre-fix republish)`,
    )
}

// Replace every task's `seenAt` with the `readThrough` marker (see
// migrateSeenAt). One clock reading for the whole pass: a caught-up task is read
// through the moment the migration ran.
async function backfillReadThrough(): Promise<void> {
  const now = new Date().toISOString()
  await backfillTasks({
    label: 'seenAt→readThrough',
    needsWork: needsSeenAtMigration,
    apply: (t) => migrateSeenAt(t, now),
  })
}

const port = Number(process.env.PORT ?? 6181)
if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
  // Before the boot work below, so a slow boot shows up as a blocked loop.
  writeSlowLine = fileWriter(path.join(DATA_ROOT, 'logs', 'slow.log'))
  slowLog.start()

  // Finish durable migrations, then claim every recoverable active task before
  // accepting archive or mutation requests. driveTask takes its in-memory claim
  // synchronously before its first await, so recoverQueues may return while the
  // daemon reattachment proceeds without leaving an unguarded move window.
  await backfillArtifactsToAttachments()
  await backfillReadThrough()
  await recoverQueues()

  // Loopback only: this API controls agent processes and serves private task
  // conversations. Every client reaches it as `localhost`
  // (Vite's proxy, the daemon, the in-task CLI), which falls back from ::1 to
  // 127.0.0.1.
  const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' })
  console.log(`api listening on http://127.0.0.1:${port}`)

  // Accept the host daemon's WebSocket and route runs to it. The server's
  // @hono/node-server serve() returns a Node http.Server, which we hand to the WS
  // layer to handle the /daemon upgrade. The daemon owns usage end to end
  // (decision 6): each pushed snapshot lands straight in the cache the tasks poll
  // embeds and the daemon's connect-time push primes it.
  attachDaemonServer(server as unknown as import('node:http').Server, {
    token: DAEMON_TOKEN,
    // Warn at register time about a slug mismatch between how the daemon was
    // launched and the projects this server serves — the usual silent cause of a
    // task wedging with "daemon does not serve this project". A project we serve
    // that the daemon doesn't is the one that breaks tasks (missing); a slug the
    // daemon serves that we don't is harmless launch-arg drift (extra), logged for
    // symmetry. Both point back at the PROJECT_DIRS the two sides were launched with.
    onRegister: (slugs) => {
      const served = new Set(slugs)
      const configured = new Set(PROJECTS.map((p) => p.slug))
      const missing = PROJECTS.map((p) => p.slug).filter((s) => !served.has(s))
      const extra = slugs.filter((s) => !configured.has(s))
      if (missing.length)
        console.warn(
          `daemon does NOT serve ${missing.length} configured project(s): ` +
            `${missing.join(', ')} — tasks for these will wedge. ` +
            `Launch the daemon with the same project dirs as the server.`,
        )
      if (extra.length)
        console.warn(
          `daemon serves ${extra.length} project(s) this server doesn't: ` +
            `${extra.join(', ')} — launch-arg drift, harmless.`,
        )
    },
    onTelemetry: (agent, items) => {
      telemetryCache.set(agent, items)
    },
    onCheckoutCleanupFailed: ({ project, taskId, error }) => {
      void recordCleanupFailure(project, taskId, error)
    },
    onApps: (apps) => {
      const next = new Map<string, string[]>()
      for (const { project, taskId } of apps)
        next.set(project, [...(next.get(project) ?? []), taskId])
      tasksWithApps = next
    },
  })
  console.log(`daemon WS endpoint at ws://localhost:${port}/daemon`)
  console.log('projects:')
  for (const p of PROJECTS) console.log(`  ${p.slug}  ${p.path}`)
  // Launch due scheduled tasks on boot (catching any whose time passed while the
  // server was down), then sweep every 15s to launch each as it comes due.
  void launchScheduled()
  const scheduler = setInterval(() => void launchScheduled(), 15_000)

  // Shut down cleanly when the watcher restarts us (or on Ctrl-C): stop the
  // scheduler and let the HTTP server finish the requests already in flight
  // before exiting, so a reload doesn't drop a write mid-flight. In-flight runs
  // need no special handling — they live in the daemon, which outlives the
  // server; the fresh process reattaches over the WS and resumes each from the
  // persisted cursor (resume-from). A timeout forces the exit if a connection
  // refuses to close.
  let shuttingDown = false
  function shutdown(): void {
    if (shuttingDown) return
    shuttingDown = true
    clearInterval(scheduler)
    // A backstop, not the routine exit — and it must stay well under daemon.ts's
    // RECONNECT_GRACE_MS (15s). Closing the daemon link below arms that grace,
    // and a process that outlived it would push `crashed` into runs whose daemon
    // is alive and well: a platform-kill wedge on disk, and the `runId` the fresh
    // server needs to reattach deleted with it.
    const force = setTimeout(() => process.exit(0), 3_000)
    force.unref()
    server.close(() => {
      clearTimeout(force)
      process.exit(0)
    })
    // After server.close(), so the listener is already shut. Without this the
    // callback above never fires at all — the daemon's upgraded socket holds the
    // drain open forever and the force timer is the only way out. In-flight HTTP
    // is deliberately untouched: that is what the drain exists to finish.
    closeDaemonConnections()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
