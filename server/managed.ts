import { conversationEntries } from '../shared/conversationText'
import { entryMessage, entryRide, openRide, type TimelineEntry } from '../shared/timeline'
import type { Attachment } from './attachments'
import {
  hasOwnScheduledRide,
  hasPendingTrigger,
  lastFlowItem,
  publicTaskStatus,
  rideAttachments,
  userItems,
  type Item,
  type PendingTriggers,
  type Ride,
} from './tasks'

// Delivering a managed child's results to the task that launched it, and a
// `send --await` answer to the task that asked. Managed delivery is computed
// from current state on each pass, because a parent's turn ending and a child's
// ride ending are writes to two files and can land in either order.

export type FamilyTask = PendingTriggers & {
  id: string
  title?: string
  status: string
  runId?: string
  queued?: string[]
  pendingNotify?: unknown
  rides?: Ride[]
  items?: Item[]
  childrenSeen?: Record<string, string>
}

export type Family = {
  tasks: Map<string, FamilyTask>
  childrenOf: (id: string) => string[]
  // Held by a live drive, which a task's own record can't show.
  driving: (id: string) => boolean
  // Tasks with an answer on the way to their `send --await`.
  awaitingAnswer: Set<string>
}

function closedRides(task: FamilyTask): (Ride & { endedAt: string })[] {
  return (task.rides ?? []).filter((r): r is Ride & { endedAt: string } => !!r.endedAt)
}

function unseenRides(parent: FamilyTask, child: FamilyTask) {
  const seen = parent.childrenSeen?.[child.id] ?? ''
  return closedRides(child).filter((r) => r.endedAt > seen)
}

function deliveredTo(child: FamilyTask, ride: Ride) {
  return userItems(child).filter((i) => i.deliveredIn === ride.id)
}

// A ride left with no message of its own, because a restart resumed it or a retry
// took its message away, is attributed to the ride before it. A best guess: the
// record doesn't say who it was for.
function startedOnlyByUser(child: FamilyTask, ride: Ride): boolean {
  const senders = deliveredTo(child, ride).filter(
    (i) => !(i.from && 'lander' in i.from && i.from.lander === 'restart'),
  )
  if (senders.length) return senders.every((i) => !i.from)
  const rides = child.rides ?? []
  const previous = rides[rides.indexOf(ride) - 1]
  return !!previous && startedOnlyByUser(child, previous)
}

function startedBy(sender: string, child: FamilyTask, ride: Ride): boolean {
  return deliveredTo(child, ride).some(
    (i) => i.from && 'task' in i.from && i.from.task === sender && i.from.via !== 'notify',
  )
}

function hasWakingActivity(parent: FamilyTask, child: FamilyTask): boolean {
  return unseenRides(parent, child).some((r) => !startedOnlyByUser(child, r))
}

function idle(task: FamilyTask, family: Family): boolean {
  return !family.driving(task.id) && !task.runId && !openRide(task)
}

// A deferred launch or a wedged task's deferred retry holds its queue back on
// purpose; only a queue about to be driven means more work is coming.
function queuedToRun(task: FamilyTask): boolean {
  if (task.status === 'landed' || !task.queued?.length) return false
  return !(hasPendingTrigger(task) && !hasOwnScheduledRide(task))
}

export function settled(id: string, family: Family): boolean {
  const task = family.tasks.get(id)
  if (!task) return true
  // Lander delivers nothing to a landed task, so only work still running under
  // it holds it, not results or answers it hasn't received.
  if (task.status === 'landed')
    return idle(task, family) && family.childrenOf(id).every((c) => settled(c, family))
  if (!idle(task, family) || queuedToRun(task) || task.pendingNotify) return false
  if (family.awaitingAnswer.has(id)) return false
  return unsettledChildren(id, family).length === 0
}

export function unsettledChildren(id: string, family: Family): string[] {
  const task = family.tasks.get(id)
  return family.childrenOf(id).filter((childId) => {
    const child = family.tasks.get(childId)
    return !settled(childId, family) || (!!task && !!child && hasWakingActivity(task, child))
  })
}

// How long a settled child's results wait for its siblings to settle before
// they wake the parent on their own.
export const RESULTS_WAIT_MS = 10 * 60_000

function childTasks(id: string, family: Family): FamilyTask[] {
  return family.childrenOf(id).flatMap((c) => family.tasks.get(c) ?? [])
}

export function wakeDue(parentId: string, family: Family, now: number): boolean {
  const parent = family.tasks.get(parentId)
  if (!parent || parent.status !== 'riding') return false
  if (!idle(parent, family) || parent.queued?.length) return false
  // Children the parent is already waiting to see land are its own plan.
  const children = childTasks(parentId, family).filter((c) => !parent.waitingFor?.includes(c.id))
  const waking = children.filter((c) => hasWakingActivity(parent, c))
  if (!waking.length) return false
  if (children.every((c) => settled(c.id, family))) return true
  return waking.some(
    (c) =>
      settled(c.id, family) &&
      Date.parse(unseenRides(parent, c).at(-1)!.endedAt) + RESULTS_WAIT_MS <= now,
  )
}

function rideText(child: FamilyTask, ride: Ride): string {
  const text = lastFlowItem(child, ride.id)?.text?.trim()
  if (!text) return `(This turn ended without a reply: ${ride.outcome ?? 'unknown'}.)`
  return ride.outcome === 'done' ? text : `(This turn was cut short: ${ride.outcome}.)\n${text}`
}

// Past this many characters of replies, the reader gets a count of each task's
// unread messages instead of the replies, and reads what it needs with
// `lander view`.
export const REPLIES_MAX_CHARS = 6000

function fitOrCount(lead: string, replies: string, counts: () => string[]): string {
  return replies.length > REPLIES_MAX_CHARS
    ? `${lead}. \`lander view <id> --messages <N>\` shows a task's last N messages.\n\n${counts().join('\n')}`
    : `${lead}:\n\n${replies}`
}

function sentBy(reader: string, entry: TimelineEntry): boolean {
  const from = entryMessage(entry)?.from
  return !!from && 'task' in from && from.task === reader
}

// The messages `lander view` shows from the first one in `rides` or after
// `seen`, not counting the reader's own messages that start them: it wrote
// those, and a launch brief can be far longer than the reply.
function unreadMessages(reader: string, task: FamilyTask, rides: Ride[], seen: string) {
  const unseen = new Set(rides.map((r) => r.id))
  const entries = conversationEntries(task, { expand: false })
  const first = entries.findIndex(({ entry }) => {
    if (sentBy(reader, entry)) return false
    const ride = entryRide(entry)
    return ride ? unseen.has(ride) : entry.at > seen
  })
  const unread = first < 0 ? [] : entries.slice(first)
  return {
    count: unread.length,
    chars: unread.reduce((n, { block }) => n + block.text.length, 0),
  }
}

function taskName(task: FamilyTask): string {
  return task.title ? `${task.id} (${task.title})` : task.id
}

function nameAndState(task: FamilyTask): string {
  return `${taskName(task)}, now ${publicTaskStatus(task) ?? task.status}`
}

// What started a reply's turn, from the reader's side.
function replyLabel(reader: string, child: FamilyTask, ride: Ride): string {
  if (startedBy(reader, child, ride)) return 'Its reply to your message:'
  const senders = deliveredTo(child, ride).map((i) => i.from)
  const other = senders.find((f) => f && 'task' in f && f.task !== reader)
  if (other && 'task' in other) return `Its reply to a message from ${other.task}:`
  if (senders.some((f) => !f)) return "Its reply to the user's message:"
  return 'Its latest turn:'
}

function countLine(reader: string, task: FamilyTask, rides: Ride[], seen: string): string {
  const { count, chars } = unreadMessages(reader, task, rides, seen)
  return `${nameAndState(task)}: ${count} ${count === 1 ? 'message' : 'messages'}, ${chars.toLocaleString('en-US')} characters`
}

export type Notice = { text: string; attachments: Attachment[] }

// What a task that sent `send --await` is told when the turn answering it ends.
export function answerNotice(asker: string, task: FamilyTask, ride: Ride): Notice {
  const rides = task.rides ?? []
  const seen = rides.slice(0, rides.indexOf(ride)).at(-1)?.endedAt ?? ''
  return {
    text: fitOrCount(
      `${nameAndState(task)}, replied to the message you sent with --await`,
      rideText(task, ride),
      () => [countLine(asker, task, [ride], seen)],
    ),
    attachments: rideAttachments(task, ride.id),
  }
}

export type ChildResults = Notice & { seen: Record<string, string> }

function stillWorking(working: FamilyTask[]): string {
  if (!working.length) return ''
  return `\n\nStill working: ${working.map(taskName).join(', ')}. Lander will wake you with their results.`
}

export function childResults(parentId: string, family: Family): ChildResults | undefined {
  const parent = family.tasks.get(parentId)
  if (!parent) return undefined
  const children = childTasks(parentId, family)
  const sections: string[] = []
  const unread: [FamilyTask, Ride[]][] = []
  const attachments: Attachment[] = []
  const seen: Record<string, string> = {}
  for (const child of children) {
    const rides = unseenRides(parent, child)
    const last = rides.at(-1)
    if (!last) continue
    unread.push([child, rides])
    const kept = rides.filter((r) => r === last || startedBy(parent.id, child, r))
    const omitted = rides.length - kept.length
    const parts = kept.map((r) => `${replyLabel(parent.id, child, r)}\n${rideText(child, r)}`)
    if (omitted)
      parts.splice(
        -1,
        0,
        `(${omitted} other ${omitted === 1 ? 'turn' : 'turns'} not shown; \`lander view ${child.id} --messages all\` has them.)`,
      )
    sections.push(`From ${nameAndState(child)}.\n${parts.join('\n\n')}`)
    attachments.push(...kept.flatMap((r) => rideAttachments(child, r.id)))
    seen[child.id] = last.endedAt
  }
  if (!sections.length) return undefined
  const text = fitOrCount(
    'Tasks you manage have messages you have not read',
    sections.join('\n\n'),
    () =>
      unread.map(([child, rides]) =>
        countLine(parent.id, child, rides, parent.childrenSeen?.[child.id] ?? ''),
      ),
  )
  const working = children.filter((c) => !settled(c.id, family))
  return { text: text + stillWorking(working), attachments, seen }
}
