import { dateCategory, localDayStart } from './format'
import { isUnread } from './readMarker'
import { taskKey, taskKeyOf } from './taskRef'
import type { TaskMatches } from '../shared/conversationSearch'
import type {
  DateCategory,
  TaskView,
  TaskWithProject,
  TimeFilter,
} from './types'

// One row of the sidebar's task list: a sticky status header, a date subheader
// (when a status's tasks span more than one date bucket), or a task. Each task
// row keeps its orderedTasks index so the roving-tabindex refs and keyboard
// navigation stay aligned with that array.
//
// Outside the Starred view, starred tasks are also listed in a leading section
// whose header is a status row with status 'starred', so orderedTasks can hold
// a task twice.
//
// A header carries the tasks under it, so the list never has to re-derive a
// section's membership from the bucketing rule. A status header that `split`s
// into date subheaders still carries all of its status's tasks; the section a
// header's archive menu acts on is its leaf — a date subheader, or a status
// header that didn't split.
export type TaskRow =
  | {
      kind: 'status'
      key: string
      status: string
      first: boolean
      split: boolean
      tasks: TaskWithProject[]
    }
  | {
      kind: 'date'
      key: string
      category: DateCategory
      status: string
      first: boolean
      tasks: TaskWithProject[]
    }
  | {
      kind: 'task'
      key: string
      task: TaskWithProject
      index: number
      // Where the search query matched the task's conversation, if it did.
      // Only the task's row in its status section lists them.
      matches?: TaskMatches
      // Listed in the Starred section, on one line.
      compact: boolean
    }

// Everything the list rendering needs, derived in one pass from the raw task
// list and the active filters. Pure — time enters only through `now`.
export type TaskListShape = {
  // The filtered tasks in display order: the Starred section by recency, then
  // status groups, recency within each.
  orderedTasks: TaskWithProject[]
  // orderedTasks interleaved with its status/date headers.
  taskRows: TaskRow[]
  // Per-status counts for the summary row below the filter dropdown, ordered
  // left-to-right as the reverse of the list (landed, paced, riding, wedged
  // — STATUS_RANK descending). Only statuses present after filtering appear.
  statusCounts: [string, number][]
  starredCount: number
  // Start of today in local-time ms, for formatting each row's time.
  todayStart: number
  // The search box's query, which titles and match excerpts are highlighted
  // against ('' when not searching).
  query: string
  families: Families
}

// Which of the given tasks a task launched to manage, and the reverse, by task
// key.
export type Families = {
  childrenOf: Map<string, TaskWithProject[]>
  parentOf: Map<string, TaskWithProject>
}

export function taskFamilies(tasks: TaskWithProject[]): Families {
  const byKey = new Map(tasks.map((t) => [taskKeyOf(t), t]))
  const childrenOf = new Map<string, TaskWithProject[]>()
  const parentOf = new Map<string, TaskWithProject>()
  for (const child of tasks) {
    if (!child.managed || !child.spawnedBy) continue
    const parent = byKey.get(taskKey(child.projectSlug, child.spawnedBy))
    if (!parent) continue
    const parentKey = taskKeyOf(parent)
    childrenOf.set(parentKey, [...(childrenOf.get(parentKey) ?? []), child])
    parentOf.set(taskKeyOf(child), parent)
  }
  for (const children of childrenOf.values()) children.sort(compareTasks)
  return { childrenOf, parentOf }
}

// Group tasks by status — wedged (needs the user) first, then riding,
// paced, and landed last. Unknown statuses sort just ahead of landed.
const STATUS_RANK: Record<string, number> = {
  wedged: 0,
  riding: 1,
  paced: 2,
  landed: 4,
}

// Newest first, on the same timestamp the date bucketing reads. An unparseable
// one buckets as 'older', so it sorts to the back rather than wherever string
// comparison would drop it.
function byRecency(a: TaskWithProject, b: TaskWithProject): number {
  const left = Date.parse(a.updatedAt ?? a.createdAt)
  const right = Date.parse(b.updatedAt ?? b.createdAt)
  const l = Number.isNaN(left) ? -Infinity : left
  const r = Number.isNaN(right) ? -Infinity : right
  return l === r ? 0 : r - l
}

// The list's order: status groups, then most recent first.
export function compareTasks(a: TaskWithProject, b: TaskWithProject): number {
  return (
    (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3) ||
    byRecency(a, b)
  )
}

export function buildTaskRows(
  tasks: TaskWithProject[],
  opts: {
    view: TaskView
    timeFilter: TimeFilter
    // The search box's query, already trimmed and lowercased.
    query: string
    // The tasks whose conversations the server's search matched, by task key.
    // These can trail `query` until the server has answered for it, so for a
    // moment the list can hold the last query's matches.
    matches: Map<string, TaskMatches> | null
    // Tasks to keep in the Unread view even though they've been read (see the
    // sticky-unread set in App).
    stickyUnread: Set<string>
    now: Date
  },
): TaskListShape {
  const { view, timeFilter, query, stickyUnread, now } = opts
  const conversationHits = query ? opts.matches : null
  const families = taskFamilies(tasks)

  // The update-time bound the time filter imposes, in ms (local time), or null
  // for 'any'. 'today'/'week' keep tasks at or after the start of today / this
  // week (Sunday); 'older' keeps tasks strictly before the start of this week.
  const timeCutoff = (() => {
    if (timeFilter === 'any') return null
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    if (timeFilter === 'week' || timeFilter === 'older')
      start.setDate(now.getDate() - now.getDay())
    return { ms: start.getTime(), before: timeFilter === 'older' }
  })()

  // Filter by time window, then by title and conversation (case-insensitive),
  // before grouping.
  const filteredTasks = tasks.filter((t) => {
    if (timeCutoff != null) {
      const ts = Date.parse(t.updatedAt ?? t.createdAt)
      if (!Number.isNaN(ts)) {
        if (timeCutoff.before ? ts >= timeCutoff.ms : ts < timeCutoff.ms)
          return false
      }
    }
    if (view === 'unread' && !isUnread(t) && !stickyUnread.has(taskKeyOf(t)))
      return false
    if (view === 'starred' && !t.starred) return false
    if (!query) return true
    return (
      t.title.toLowerCase().includes(query) ||
      conversationHits?.has(taskKeyOf(t)) === true
    )
  })
  // The Starred section lists a starred managed child too, as the Starred view
  // does.
  const starredTasks = view === 'starred'
    ? []
    : filteredTasks.filter((t) => t.starred).sort(byRecency)
  // Managed children stay out of the list, search results included: each one's
  // result reaches the user through its parent. Only a starred one is listed on
  // its own.
  const matchedTasks = view === 'starred'
    ? filteredTasks
    : filteredTasks.filter((t) => !families.parentOf.has(taskKeyOf(t)))

  // Sort into status groups, most recent first within each. The order is
  // established here rather than inherited from the caller: the displayed list
  // arrives sorted (see loadShownTasks) but a settled local mutation puts a
  // freshly-updated task back in its old slot, and the date bucketing below
  // depends on recency order. Out of order, a status can reopen a bucket it
  // already closed and emit a second subheader carrying the same row key.
  const groupedTasks = [...matchedTasks].sort(compareTasks)
  const orderedTasks = [...starredTasks, ...groupedTasks]

  const todayStart = localDayStart(now)
  const weekStart = (() => {
    const s = new Date(todayStart)
    s.setDate(s.getDate() - s.getDay())
    return s.getTime()
  })()

  const categoryOf = (t: TaskWithProject) =>
    dateCategory(t.updatedAt ?? t.createdAt, todayStart, weekStart)
  const dateCatsByStatus = new Map<string, Set<DateCategory>>()
  for (const t of groupedTasks) {
    const set = dateCatsByStatus.get(t.status) ?? new Set<DateCategory>()
    set.add(categoryOf(t))
    dateCatsByStatus.set(t.status, set)
  }

  // Flatten orderedTasks into a list of rows interleaved with sticky headers:
  // a status header at every status change and, within a status whose tasks
  // span more than one date bucket, a date subheader at every bucket change.
  // Each header collects the tasks that follow it until the next header of its
  // own kind.
  const taskRows: TaskRow[] = []
  const taskRow = (task: TaskWithProject, index: number, compact: boolean): TaskRow => ({
    kind: 'task',
    key: (compact ? 'starred-' : '') + taskKeyOf(task),
    task,
    index,
    matches: compact ? undefined : conversationHits?.get(taskKeyOf(task)),
    compact,
  })
  if (starredTasks.length > 0) {
    taskRows.push({
      kind: 'status',
      key: 'status-starred',
      status: 'starred',
      first: true,
      split: false,
      tasks: starredTasks,
    })
    starredTasks.forEach((task, index) => taskRows.push(taskRow(task, index, true)))
  }
  let statusRow: Extract<TaskRow, { kind: 'status' }> | null = null
  let dateRow: Extract<TaskRow, { kind: 'date' }> | null = null
  groupedTasks.forEach((task, groupIndex) => {
    if (task.status !== statusRow?.status) {
      statusRow = {
        kind: 'status',
        key: `status-${task.status}`,
        status: task.status,
        // The first section gets no leading gap (nothing precedes it).
        first: taskRows.length === 0,
        split: (dateCatsByStatus.get(task.status)?.size ?? 0) > 1,
        tasks: [],
      }
      taskRows.push(statusRow)
      dateRow = null
    }
    const category = categoryOf(task)
    if (statusRow.split && category !== dateRow?.category) {
      dateRow = {
        kind: 'date',
        key: `date-${task.status}-${category}`,
        category,
        status: task.status,
        // The first date in a status sits directly under the status header
        // (dateRow is reset to null at each status change).
        first: dateRow === null,
        tasks: [],
      }
      taskRows.push(dateRow)
    }
    statusRow.tasks.push(task)
    dateRow?.tasks.push(task)
    taskRows.push(taskRow(task, starredTasks.length + groupIndex, false))
  })

  const statusCounts = (() => {
    const counts = new Map<string, number>()
    for (const t of matchedTasks) {
      counts.set(t.status, (counts.get(t.status) ?? 0) + 1)
    }
    return [...counts.entries()].sort(
      (a, b) => (STATUS_RANK[b[0]] ?? 3) - (STATUS_RANK[a[0]] ?? 3),
    ) as [string, number][]
  })()

  return {
    orderedTasks,
    taskRows,
    statusCounts,
    starredCount: starredTasks.length,
    todayStart,
    query,
    families,
  }
}
