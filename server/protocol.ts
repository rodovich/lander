// The shared message contract for the daemon ⇄ server WebSocket link. Types
// only: the daemon and server exchange these shapes as the run lifecycle crosses
// the network. It must not import index.ts or carry any runtime logic.
//
// (AttachmentRef below carries a turn's attachments to the daemon.)

import type { Step, Usage } from '../shared/stream'

// One window of the OAuth usage payload, as the server caches and serves it.
export type UsageWindow = { utilization: number; resetsAt: string | null }

// The cached usage snapshot: the session and weekly windows (either null when the
// account API didn't report it).
export type UsageBody = { session: UsageWindow | null; weekly: UsageWindow | null }

// A presentation-agnostic telemetry datum a flow publishes for a status readout.
// The server caches and serves these opaquely; only the producing adapter knows
// what they mean. Mirrors the client copy in src/types.ts (kept in sync by hand,
// like the other shared shapes here). Three kinds: text (labeled string), count
// (labeled number, shown abbreviated), meter (value/max bar with an optional
// 'warn' band and a preformatted note like "resets 3:45 PM").
export type TelemetryItem =
  | { id: string; label: string; type: 'text'; value: string }
  | { id: string; label: string; type: 'count'; value: number; unit?: string }
  | {
      id: string
      label: string
      type: 'meter'
      value: number
      max: number
      level?: 'ok' | 'warn'
      note?: string
    }

// What a driver flow announces about itself. Lives here rather than under
// daemon/ because both sides read it now: the daemon builds it from its bundled
// flow modules, and the server caches it, serves it to the picker, and derives
// each flow's capabilities from it. Mirrors the client copy in src/types.ts
// (kept in sync by hand, like TelemetryItem above).
//
// `capabilities` is the announced replacement for the compiled-in adapter
// booleans. Two of them are advisory and deliberately have no consumer, because
// something already gates on the datum itself. `rateLimitRetry` documents
// whether a failed turn can get a reset timestamp, from the flow's stream or
// from its usage snapshot, but the scheduled-retry option gates on one being
// present. `reportsCost` documents whether turns carry a dollar cost, and the
// footer shows whatever cost a turn reported.
export type FlowMeta = {
  api: number
  name: string
  description: string
  driver: boolean
  capabilities: {
    grants: { task: boolean; project: boolean; placeholder?: string }
    usageSnapshot: boolean
    rateLimitRetry: boolean
    reportsCost: boolean
  }
  inputs?: Record<string, unknown>
  // The human-facing reason a project-scope grant is refused, for a flow whose
  // capabilities.grants.project is false.
  projectGrantsUnsupportedReason?: string
}

// One entry in a daemon's flow announcement. The scope/project envelope ships
// now even though step 4 announces only bundled flows: flow-inversion.md commits
// to resolution precedence bundled → user (~/.lander/flows) → project
// (data/<proj>/flows), so a flat FlowMeta[] would need a second wire change one
// step later. The scope filter is consequently unexercised until step 5.
export type FlowAnnouncement = {
  scope: 'bundled' | 'user' | 'project'
  // The project slug, when scope === 'project'.
  project?: string
  meta: FlowMeta
}

// ── Server → daemon ────────────────────────────────────────────────────────

// A message attachment as it crosses to the daemon: refs only — id/name/mime/size,
// never the bytes and never a host path. The daemon fetches the bytes from the
// server's authed download endpoint and materializes them into its own per-task
// LANDER_FILES_DIR; the id keys both the store blob and that local file.
export type AttachmentRef = {
  id: string
  name: string
  mime: string
  size: number
}

// Why the next turn is being told it was revived — everything an incoming message
// changed out from under the resumed session, which remembers only its own last
// act. Two independent facts, either or both of which may be present (a marker
// with neither is never stamped):
//   `from`         — the notable status the message pulled the task out of, when
//                    it was in one. Absent when the task was merely paced.
//   `waitingUntil` — the display time of a scheduled ride the message cleared.
//                    Absent when none was; a message from another task leaves a
//                    ride the task scheduled for itself (see the /messages
//                    handler). Preformatted by the server, which owns the
//                    "Current date: …" wording this echoes; the daemon only
//                    interpolates it.
// An `await` is deliberately NOT represented: it survives an early revival (a
// real dependency an unrelated message must not cancel), so there is nothing to
// report.
export type RevivedMarker = {
  from?: 'wedged' | 'landed'
  waitingUntil?: string
}

// The ride a task has scheduled at the start of a turn, which a turn woken by
// anything else rides alongside: the display time of its time trigger
// (preformatted, as `waitingUntil` is) and the ids its `--after` names.
export type ScheduledRide = {
  at?: string
  awaiting?: string[]
  watching?: { watcher: string; args: Record<string, string> }
}

// Launch a run: like today's RunJob minus the file paths and the absolute cwd.
// The server sends the project slug plus a cwd hint (the recorded task cwd) and
// the daemon resolves the actual directory from the host paths it owns
// (decision 8) — including the task's own checkout, which it derives from the
// project and task id.
export type StartRunMessage = {
  type: 'start-run'
  runId: string
  taskId: string
  flow: string
  // The task's opaque per-flow configuration, echoed from the task and handed to
  // the flow as ctx.task.flowConfig. The server never interprets it.
  flowConfig?: Record<string, unknown>
  // The project slug; the daemon maps it to a host path.
  project: string
  // cwd hint — the recorded task.cwd. The daemon does the stat/fallback
  // resolution locally.
  recordedCwd?: string
  // The task whose worktree this task works in, when it isn't its own. The
  // daemon ignores it in a project without worktrees.
  worktreeOf?: string
  // Set only on the first turn after an incoming message revived this task. The
  // daemon renders it as a small `<task-revived>` prompt block. One-shot: the
  // server clears the task-side marker as it launches this run, so a later turn
  // never sees it.
  revived?: RevivedMarker
  // Set on every turn that starts with a ride still scheduled. The daemon renders
  // it as a `<ride-scheduled>` prompt block.
  scheduledRide?: ScheduledRide
  prompt: string
  task: {
    allow?: string[]
    // The watchers the user has enabled, which this task's agent can arm.
    watchers?: WatcherMeta[]
  }
  // The provider session to resume, when the task already has one (a prior turn
  // reported it — see SessionMessage). Absent on a task's first turn. For Claude
  // today, the daemon mints a fresh session id, launches with `--session-id`, and
  // reports it back for the server to persist and pass here (→ `--resume`) on
  // later turns. This decouples the lander task id (a short nanoid the server
  // owns) from the provider session id.
  sessionId?: string
  // The dynamic per-turn context block (git snapshot, live grants — see the
  // adapter's buildTurnContext) most recently delivered to this provider
  // session, as the server recorded it from a TurnContextMessage. The daemon
  // regenerates the block each turn and appends it to the prompt only when it
  // differs from this. Absent on a fresh session (first turn, or after a
  // relaunch sealed the old one), so the new session always gets the full block.
  turnContext?: string
  // The attachments belonging to this turn's user message(s), refs only. The
  // daemon materializes them into LANDER_FILES_DIR, generates the prompt manifest
  // block with local image paths. Absent/empty
  // when the turn carries none. Persisted on the message, so a retry/resume
  // rebuilds the same list for free.
  attachments?: AttachmentRef[]
  // The flow's opaque durable state, so it "rides in on start-run" (see the
  // flowState convention on the server Task / applyStatePatch). Additive — the
  // current compiled-in adapters never read it; a ported flow (step 3) will.
  // Absent until some flow has written state via a state-patch.
  flowState?: Record<string, unknown>
  // The revision `flowState` above is at, so a flow's state-patch producer can
  // seed its per-run counter ABOVE the server's dedupe guard. applyStatePatch
  // drops any batch with `rev <= task.flowStateRev`, so a producer that restarted
  // its counter at 1 each run would have every ride's writes after the first
  // silently discarded. The producer emits `flowStateRev + n` for its nth batch.
  // Additive; absent until a flow has written state.
  flowStateRev?: number
  env: Record<string, string>
}

// Persist a project-wide permission rule through the daemon because provider
// config lives with the host project path and provider CLI semantics.
export type ProjectGrantMessage = {
  type: 'project-grant'
  requestId: string
  project: string
  flow: string
  rule: string
}

// Interrupt a run now (a human wedged the task); the daemon SIGKILLs the child
// and emits a `done { interrupted: true }`.
export type InterruptMessage = {
  type: 'interrupt'
  runId: string
}

// On reconnect, the server tells the daemon the last seq it applied for a live
// run; the daemon replays buffered updates after `seq` (and re-sends `done` if
// the run already finished). A run the daemon no longer holds (it restarted —
// decision 2) is answered with an aborting `done`.
export type ResumeFromMessage = {
  type: 'resume-from'
  runId: string
  seq: number
}

// The server has applied a run's `done`; the daemon may drop that run's replay
// buffer. Until this lands the daemon retains the buffer (so a reconnect can
// replay), bounded by a timeout so a lost ack can't leak it forever.
export type AckMessage = {
  type: 'ack'
  runId: string
}

// ── Task hooks ─────────────────────────────────────────────────────────────
// A hook is a flow module a project checks in at
// `.lander/hooks/<trigger>/<by>/<name>.js` and lander runs when some other task
// reaches a defined state (docs/tmp/hooks.md). Resolving which modules a tree
// declares is a git question, so the daemon answers it; whether a given version
// may run is an approval question, so the server answers that. The two halves
// meet on these shapes, and neither carries the other's knowledge: the daemon
// never learns what is approved, and the server's store is an opaque set of
// (path, blob) strings with no repository semantics.

// One (trigger, by) directory pair to enumerate. An absent field matches every
// value at that level, so `{}` selects everything the tree declares. Both are
// open sets of directory names rather than closed unions — adding a principal
// later must not mean touching a mirrored type.
export type HookSelector = { trigger?: string; by?: string }

// The approval unit: a path together with the blob it carried. The pair rather
// than the blob alone, because with the trigger in the path the same content at a
// different path fires at a different time.
export type HookPair = { path: string; blob: string }

// One module a commit reaches under `.lander/hooks/`.
export type HookDeclaration = {
  path: string
  blob: string
  trigger: string
  by: string
  name: string
  // Blobs this path carried earlier in the enumerated commit's ancestry, most
  // recent first, excluding `blob` itself — the fallback candidates when the
  // declared version is not approved.
  ancestry: string[]
  // The ancestry walk hit its commit limit, so the list is a prefix rather than
  // the whole history of the path.
  ancestryTruncated?: boolean
}

export type HooksResolution = {
  // The checkout the tree was read from — a task's worktree when it has one.
  cwd: string
  // The commit enumerated. Absent when nothing is reachable to enumerate from.
  commit?: string
  // Why there is no commit: 'not-a-repo' | 'unborn-head'.
  reason?: string
  // Present when the request asked to enumerate; empty when the tree declares
  // nothing matching.
  declared?: HookDeclaration[]
  trustRoot?: {
    ref: string
    // Absent when the ref does not resolve in this checkout.
    commit?: string
    // Why it did not: 'unresolved-ref' | 'invalid-ref'.
    reason?: string
    // Every pair the trust root's tip carries under `.lander/hooks/`, when the
    // request asked to enumerate.
    tip?: HookPair[]
    // Of the pairs the request asked about, those found at that path somewhere in
    // the trust root's history — a version that has since moved on from the tip.
    found?: HookPair[]
    // Paths whose history walk hit its limit, so a miss on one means "not found
    // within the limit" rather than "never on the trust root".
    historyTruncated?: string[]
  }
}

// Which checkout to work in, as hints the daemon resolves the same way it
// resolves a run's launch dir — so a task working in its own checkout is
// answered from that checkout. All absent → the project root.
//
// `taskId` locates a checkout the daemon manages for the task, which it
// derives from the id rather than from any hint the task wrote.
export type CheckoutHints = {
  taskId?: string
  // The task whose checkout `taskId` shares, as on StartRunMessage.
  worktreeOf?: string
  flow?: string
  recordedCwd?: string
}

// Ask the daemon what a checkout declares. Request/response like
// `project-grant`: the server correlates on `requestId` and times out on its own.
export type HooksResolveMessage = CheckoutHints & {
  type: 'hooks-resolve'
  requestId: string
  // The project slug; the daemon maps it to a host path.
  project: string
  // The remote-tracking ref this project approves wholesale, when it designates
  // one. The server holds the setting; the daemon only reads the ref.
  trustRoot?: string
  // Enumerate the tree (and, with a trust root, that ref's tip).
  declare?: { select?: HookSelector[]; ancestryLimit?: number }
  // Scan the trust root's history for these pairs — the second phase, for
  // declared pairs the server could answer from neither the tip nor its store.
  history?: { pairs: HookPair[]; limit?: number }
}

// Run one approved hook against one target. Request/response like
// `hooks-resolve`, with a much longer timeout: a body may run for minutes.
//
// The daemon spawns a short-lived host per run and never imports the body
// itself. Hook bodies are user-authored code with daemon privileges, and a throw
// or a hang in-process would take down the owner of every in-flight run — the
// same containment reasoning that puts a ride's flow in its own host, and the
// reason the in-process `onGrant`/`onStatus` pattern is explicitly not the
// precedent here.
export type HookRunMessage = {
  type: 'hook-run'
  requestId: string
  // The project slug; the daemon maps it to a host path.
  project: string
  // The fire this run answers. Minted when the fire was recorded and stable
  // across retries, so an interrupted run's retry is recognizable as the same
  // fire on both sides.
  fireId: string
  // The target, plus the hints that locate its checkout — resolved the same way
  // a run's launch dir is, so a task working in its own checkout is answered
  // from that checkout.
  target: { id: string } & Omit<CheckoutHints, 'taskId'>
  trigger: {
    kind: string
    by: string
    at: string
    // `ride-ended` only: the ride that closed, and how.
    rideId?: string
    outcome?: string
  }
  hook: {
    path: string
    // The blob to materialize — `HookOutcome.runs`, which is the declared
    // version when it is approved and the most recent approved ancestor when it
    // is not. Named for the field it comes from, because dispatching the
    // *declared* blob instead would make an approved hook stop running the
    // moment anyone committed an unreviewed edit.
    runs: string
    name: string
    trigger: string
    by: string
  }
  // How the host reaches the server back, and what it presents. Server-owned,
  // exactly as StartRunMessage.env is.
  callback: { api: string; project: string; token: string }
  // The body's own budget, and the point at which the daemon kills the host
  // group regardless. Both below the server's wait, so a late report is never
  // dropped by a timed-out exchange.
  timeoutMs: number
  killMs: number
}

// What a hook run did, as the host reports it and the server records it.
export type HookRunReport = {
  // `refused` is the T7 case — approval withdrawn between dispatch and
  // materialization. `credential-unknown` is deliberately separate: the server
  // restarts on every `server/**` edit and no longer holds the token, which is
  // nobody's fault and must neither read as a revocation nor finish the fire.
  outcome:
    | 'ran'
    | 'refused'
    | 'credential-unknown'
    | 'already-running'
    | 'error'
    | 'timeout'
  // What ctx.report was given, in order.
  reports: string[]
  // The tail of whatever the body and its children wrote to stdout/stderr. The
  // host's own event stream is on fd 3, so this is the body's alone.
  output?: string
  error?: string
  durationMs?: number
}

export type HookRunResultMessage = {
  type: 'hook-run-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  report?: HookRunReport
}

// A bundled watcher, as the daemon announces it.
export type WatcherMeta = {
  name: string
  description: string
  args: Record<string, { required?: boolean; description: string }>
}

// Run one watcher for one task, in the task's checkout.
export type WatcherRunMessage = CheckoutHints & {
  type: 'watcher-run'
  requestId: string
  project: string
  watcher: string
  args: Record<string, string>
  // The state last saved for this task, watcher, and args; absent on the first
  // run.
  prevState?: unknown
  // The watcher's budget, below the server's wait so its answer always arrives.
  timeoutMs: number
}

export type WatcherOutcome =
  | { kind: 'quiet'; state: unknown }
  | { kind: 'fired'; state: unknown; message: string }
  | { kind: 'error'; error: string; permanent: boolean }

export type WatcherRunResultMessage = {
  type: 'watcher-run-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  outcome?: WatcherOutcome
}

// The task is done with its checkout — landed with nothing left to run against
// it, or archived. The daemon runs the project's cleanup command and removes the
// git worktree it manages for the task, if there is one; it owns whether there
// is, so this is sent for any landing or archive and is a no-op otherwise.
// Fire-and-forget: a lost one leaves the worktree and whatever its cleanup would
// have torn down, until the task is landed or archived again.
export type ReleaseCheckoutMessage = {
  type: 'release-checkout'
  project: string
  taskId: string
}

export type AppStatusMessage = {
  type: 'app-status'
  requestId: string
  project: string
  taskId: string
}

export type ManagedApp = {
  phase: 'starting' | 'running' | 'not-responding' | 'failed' | 'stopping'
  everListened: boolean
  elapsedMs: number
  remainingMs: number
  // Its task has been riding within the last couple of minutes, so running out
  // of time won't stop it yet.
  held: boolean
  logPath: string
}

export type AppStatus = {
  // Absent while the URL can't be resolved.
  url?: string
  listening: boolean
  canStart: boolean
  // Present when lander started the app.
  managed?: ManagedApp
}

export type AppAction = 'start' | 'stop' | 'restart'

export type AppActionMessage = {
  type: 'app-action'
  requestId: string
  project: string
  taskId: string
  action: AppAction
}

export type AppActionResultMessage = {
  type: 'app-action-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  app?: AppStatus | null
}

// Keep an app alive: someone used its task or its link in the browser, or its
// task is mid-ride.
export type AppTouchMessage = {
  type: 'app-touch'
  project: string
  taskId: string
  reason: 'activity' | 'ride'
}

// Which tasks have an app lander is running, sent whenever that changes.
export type AppsMessage = {
  type: 'apps'
  apps: { project: string; taskId: string }[]
}

export type AppLogMessage = {
  type: 'app-log'
  requestId: string
  project: string
  taskId: string
}

export type AppLogResultMessage = {
  type: 'app-log-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  text?: string
}

export type AppStatusResultMessage = {
  type: 'app-status-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  // Null when the project configures no app or the task has no checkout.
  app?: AppStatus | null
}

export type ServerToDaemon =
  | AppStatusMessage
  | AppActionMessage
  | AppTouchMessage
  | AppLogMessage
  | StartRunMessage
  | ProjectGrantMessage
  | InterruptMessage
  | ResumeFromMessage
  | AckMessage
  | HooksResolveMessage
  | HookRunMessage
  | WatcherRunMessage
  | ReleaseCheckoutMessage

// The server has applied a `register`: if it was not draining, the daemon that
// sent it is now the primary. The dev supervisor waits on this before draining
// the daemon it replaces. Sent straight back on the registering socket, so it
// is not among the ServerToDaemon messages sendToDaemon routes.
export type RegisteredMessage = { type: 'registered' }

// ── Daemon → server ────────────────────────────────────────────────────────

// On connect (and on change), the daemon announces which project slugs it serves
// so the server can organize data dirs / `/api/projects`. Slug derivation is the
// daemon's job; the server only ever sees slugs.
export type RegisterMessage = {
  type: 'register'
  projects: { slug: string }[]
  // True while the daemon is draining for a handoff — finishing its riding turns
  // and taking no new ones. The server keeps a draining daemon off new runs (it
  // stays owner of the runs it already holds). Absent/false for a normal daemon.
  draining?: boolean
  // The run-ids this daemon currently holds, sent on every (re)connect so the
  // server rebuilds run ownership from reality and resumes each run only on its
  // true holder (never aborting it on a daemon that doesn't hold it). Omitted by a
  // pre-announcement daemon — which the server then treats the legacy way (assume
  // it holds every open run); an empty array means it genuinely holds none.
  runs?: string[]
  // The driver flows this daemon can run, with their announced meta — the flow
  // registry's source of truth. The server caches this on every PRIMARY register
  // and serves it to the picker; it also gates dispatch on it, so a flow missing
  // here is one the server refuses to dispatch rather than silently running as
  // something else.
  flows?: FlowAnnouncement[]
  // The bundled watchers this daemon can run. Absent from an older daemon,
  // which the server reads as none.
  watchers?: WatcherMeta[]
}

// A structured run update — one reduced batch of stream output, plus the
// monotonic `seq` that keys idempotent apply/replay. The daemon owns the
// reduction (reduceStreamLine + the cross-line accumulation that used to live in
// reduceRun), so it sends the *resolved* running usage and a `usageChanged` flag
// rather than the per-line inference id / final marker — this lines the message
// up 1:1 with apply.ts's `ApplyUpdate` (the server maps `seq` → its run cursor
// and folds it straight on with `applyUpdate`). `steps` is the activity the batch
// contributes; the rest mirror the accumulator's resolved state.
export type UpdateMessage = {
  type: 'update'
  runId: string
  seq: number
  steps: Step[]
  finalText?: string
  blockedIds?: string[]
  // Permission refusals this batch could not attribute to a specific tool call.
  unknownBlocked?: number
  // The run's accumulated token usage (summed across inferences, replaced by the
  // result event's authoritative total) — present only when `usageChanged`.
  usage?: Usage
  // Whether this batch moved usage; the server stores `usage` only when set.
  usageChanged: boolean
  drivingModel?: string
  reasoningEffort?: string
  // The agent CLI's version, as the flow learned it this run.
  cliVersion?: string
  rateLimitResetsAt?: string
  // The provider has recorded the turn's user message in its session (see
  // CtxEmit.committed). Latched: once set, every later update carries it.
  committed?: true
}

// Why a run failed, when that is known beyond its exit code and stderr. The
// daemon synthesizes a done for the first three: the idle watchdog fired, the
// daemon was shutting down (stopAll), or the host died without reporting a
// result. A flow reports `session-lost` when its CLI no longer has the session
// the turn asked to resume, which no retry of that session can fix.
export type DoneCause = 'idle-timeout' | 'daemon-shutdown' | 'host-crash' | FlowDoneCause
export type FlowDoneCause = 'session-lost'

// The run finished. Sent with retry/replay until the server acks; a `done` for an
// already-done run is a no-op (idempotency by runId).
export type DoneMessage = {
  type: 'done'
  runId: string
  exitCode: number
  interrupted: boolean
  stderr?: string
  // Why the run failed, when its flow or the daemon knows. Kept apart from
  // stderr, which carries whatever the agent CLI printed, warnings included.
  error?: string
  cause?: DoneCause
  // For cause 'idle-timeout': the idle window that expired, so the retry ask
  // can name the actual duration.
  idleMs?: number
  // How long the run worked: the daemon's own measurement, from the host spawn
  // to the host's last output. The elapsed-time twin of `usage`, and measured
  // here for the same reason cost is — only the process's owner sees the real
  // start and end. It is timed around the flow host, not inside any adapter, so
  // every flow reports it on one basis and no provider implements it.
  //
  // Deliberately "to the last output" rather than "to the exit": a run the idle
  // watchdog killed spent its final `idleMs` producing nothing, and billing that
  // dead air as work would make the killed runs the longest ones on record. The
  // signal is the same one that arms the watchdog, so the two agree on what
  // counts as the run doing something by construction.
  //
  // Absent when no done reaches the server at all — the daemon lost the run, or
  // the server closed the ride itself on boot recovery. Such a ride reports no
  // time rather than a wrong one, the way a turn that never reached its result
  // event reports no cost.
  durationMs?: number
  // On a failed run: when the usage windows the daemon found used up after the
  // failure have all reset. Unlike an update's `rateLimitResetsAt`, it is not
  // the agent's own report that a limit stopped the turn.
  usageFullUntil?: string
  // Present only for a run launched in a checkout the daemon manages for the
  // task, describing that checkout as the run ended. A done without this field
  // says nothing about the checkout.
  checkout?: CheckoutReport
}

// A run launched in a checkout the daemon manages for the task describes that
// checkout as the run starts and again after its tools run, so it can be shown
// before the run's done. The latest is re-sent on resume-from, ahead of the done.
export type CheckoutMessage = {
  type: 'checkout'
  runId: string
  checkout: CheckoutReport
}

// The agent has ended its turn but the run stays open, waiting on background
// work the agent started that its CLI will stop by a known time, or has stopped
// waiting. Sent on each change and re-sent on resume-from.
export type WaitingMessage = {
  type: 'waiting'
  runId: string
  waiting: boolean
}

export type CheckoutReport = {
  path: string
  // Absent while HEAD is detached.
  branch?: string
  // Every file that differs from where the checkout diverged from the main
  // checkout's HEAD: committed, uncommitted, and untracked changes together.
  files: ChangedFile[]
  // The same span divided at HEAD: the commits since that divergence and what
  // they change, then what the working tree changes on top of them, untracked
  // files included. A file changed on both sides is in both lists. Absent from
  // reports made before the split, which tasks keep on disk.
  split?: {
    commits: number
    committed: ChangedFile[]
    uncommitted: ChangedFile[]
  }
}

// Line counts are null for a binary file.
export type ChangedFile = {
  path: string
  added: number | null
  removed: number | null
}

// The provider session id learned for a task's first turn. For Claude today, the
// daemon mints it before spawning the child; future providers may report it from
// their stream. Sent once so the server can persist it on the task and pass it
// back as `sessionId` on every later turn. The daemon also holds it on the run
// record and re-sends it on resume-from, so a reconnect mid-first-turn doesn't
// lose it. The daemon never informs the agent of it.
export type SessionMessage = {
  type: 'session'
  runId: string
  sessionId: string
}

// The dynamic context block the daemon appended to this run's outgoing prompt
// (it differed from StartRunMessage.turnContext, or the session was fresh). The
// server records it as task.turnContext — separate from the user message text,
// so the UI never renders it — making it the baseline the next turn's block is
// compared against. Not sent when the block was unchanged and so not appended.
// Like `session`, it's re-sent on resume-from so a server restart can't lose it.
export type TurnContextMessage = {
  type: 'turn-context'
  runId: string
  context: string
}

export type ProjectGrantResultMessage = {
  type: 'project-grant-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
}

// A fresh telemetry snapshot for one flow's usage readout, pushed whenever the
// producing flow refreshes it (per-turn, on the reset timer, at boot). Not tied
// to any run; the server caches it keyed by flow and serves the items verbatim,
// never learning what they mean. A flow that publishes nothing (Codex) simply
// never sends this, so the usage popup leaves it out.
export type TelemetryMessage = {
  type: 'telemetry'
  flow: string
  items: TelemetryItem[]
}

// One durable-state mutation a flow produces via `ctx.state.set/delete/push/patch`.
// `path` walks into the opaque flowState tree (creating intermediate objects);
// `value` is the operand (absent for `delete`). A minimal, literal op set mirroring
// the ctx.state surface — the server folds these into task.flowState with
// applyStatePatch, never interpreting what they mean.
export type StatePatchOp = {
  op: 'set' | 'delete' | 'push' | 'patch'
  path: string[]
  value?: unknown
}

// A batch of state ops a flow's producer emits (daemon→server). `rev` is the
// producer's post-op revision counter; the server's applyStatePatch stores it and
// no-ops a batch it has already folded in (idempotent replay dedupe once a producer
// exists and re-sends buffered patches on resume-from). No producer in step 1.
export type StatePatchMessage = {
  type: 'state-patch'
  runId: string
  ops: StatePatchOp[]
  rev: number
}

export type HooksResolveResultMessage = {
  type: 'hooks-resolve-result'
  requestId: string
  ok: boolean
  error?: string
  status?: number
  resolution?: HooksResolution
}

// A project's cleanup command failed, so the task's worktree was kept.
export type CheckoutCleanupFailedMessage = {
  type: 'checkout-cleanup-failed'
  project: string
  taskId: string
  error: string
}

export type DaemonToServer =
  | RegisterMessage
  | AppStatusResultMessage
  | AppActionResultMessage
  | AppLogResultMessage
  | AppsMessage
  | CheckoutCleanupFailedMessage
  | UpdateMessage
  | DoneMessage
  | CheckoutMessage
  | WaitingMessage
  | SessionMessage
  | TurnContextMessage
  | StatePatchMessage
  | ProjectGrantResultMessage
  | TelemetryMessage
  | HooksResolveResultMessage
  | HookRunResultMessage
  | WatcherRunResultMessage
