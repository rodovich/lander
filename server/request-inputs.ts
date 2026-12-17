import type { Project } from './projects'
import { noSuchTask, readTask } from './task-store'
import { TASK_ID } from './task-identity'
import { isAttachmentId, readAttachmentMeta, type Attachment } from './attachments'
import type { RepeatSpec } from './tasks'
import { flowRegistry } from './flows'

// Resolve a requested wakeup time from either `date` (any date/time the server
// can parse) or `wait` (minutes from now). The two are mutually exclusive. Used
// by task creation (`--date`/`--wait` on `lander new`) and by `lander ride`.
// Returns the ISO launch time, null when neither was given, or an error string
// for a bad/conflicting value — so a bad request fails loudly rather than
// silently creating something that never wakes.
export function resolveSchedule(body: {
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

export function parseWatchBody(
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
export function resolveRepeat(body: {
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

// Validate an `after` body field (`--after`): the ids a task or a scheduled
// message waits on. Each must be a real task in this project, because a missing
// id counts as landed, so a typo would wake the waiter at once.
export async function resolveAfter(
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
export async function resolveAttachments(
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

// A flowConfig's own bound, distinct from the 64 KiB flowState cap: this is
// launch-time configuration, not accumulated durable state.
const FLOW_CONFIG_MAX_BYTES = 16 * 1024

// Shape and size only — the server never interprets a flowConfig's contents.
export function validateFlowConfig(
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

export function resolveNewTaskFlow(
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
