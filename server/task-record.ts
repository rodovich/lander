import type { CheckoutReport, RevivedMarker } from './protocol'
import type {
  Item,
  NotifyArming,
  PendingNotifies,
  Ride,
  ScheduledMessage,
  Watch,
} from './tasks'

export type Task = {
  // The task's own id (a short nanoid; legacy tasks carry the uuid they were
  // keyed by). Always equals the task's filename stem.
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
  // monotonically by /seen as the viewer reads, and set back by /unread.
  readThrough?: string
  starred?: true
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
  // the notifying task's mutation lock and delivered outside it.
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
