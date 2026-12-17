import { taskRefFromPath } from './taskRef'
import type { AskOption, DateCategory, EventItem, TaskView, TimeFilter } from './types'

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString()
}

export function localDayStart(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}

// The task list shows the full date+time for older rows but, for tasks updated
// today, just the time — the "Today" date header already supplies the day.
export function formatTaskTime(iso: string, todayStart: number, separator = ' • '): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  if (d.getTime() >= todayStart) return formatClock(d)
  return `${formatDay(d)}${separator}${formatClock(d)}`
}

// For a one-line row, which has room for a time or a date but not both.
export function formatTaskTimeShort(iso: string, todayStart: number): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.getTime() >= todayStart ? formatClock(d) : formatDay(d)
}

function formatClock(d: Date): string {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function formatDay(d: Date): string {
  return d.toLocaleDateString([], {
    year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'numeric',
    day: 'numeric',
  })
}

export function formatTaskLinkTooltip(href: string, activityAt?: string): string | undefined {
  const ref = taskRefFromPath(href)
  if (!ref) return undefined
  return activityAt ? `${ref.id} • ${formatTaskTime(activityAt, localDayStart(), ', ')}` : ref.id
}

// Bucket a timestamp into the list's date sections: today (>= local midnight),
// this week (>= the preceding Sunday), or older.
export function dateCategory(
  iso: string,
  todayStart: number,
  weekStart: number,
): DateCategory {
  const ts = Date.parse(iso)
  if (Number.isNaN(ts) || ts < weekStart) return 'older'
  if (ts >= todayStart) return 'today'
  return 'week'
}

export const DATE_CATEGORY_LABELS: Record<DateCategory, string> = {
  today: 'Today',
  week: 'This week',
  older: 'Older',
}

// The task list's time-window and view filters, as their menus and the page
// title name them.
export const TIME_FILTER_LABELS: Record<TimeFilter, string> = {
  ...DATE_CATEGORY_LABELS,
  any: 'Any time',
}

export const VIEW_LABELS: Record<TaskView, string> = {
  inbox: 'Inbox',
  starred: 'Starred',
  unread: 'Unread',
  archived: 'Archived',
}

// How each lifecycle event verb reads, in the timeline and in the
// conversation's markdown copy alike.
export const EVENT_VERB: Record<EventItem['eventKind'], string> = {
  launched: 'launched',
  scheduled: 'scheduled',
  awaiting: 'awaiting',
  wedged: 'wedged',
  unwedged: 'un-wedged',
  landed: 'landed',
  unlanded: 'un-landed',
  renamed: 'renamed',
  relaunched: 'relaunched',
  notified: 'received a notification',
  'cleanup-failed': 'cleanup failed',
}

export const DEFAULT_TIME_FILTER: TimeFilter = 'any'
export const DEFAULT_VIEW: TaskView = 'inbox'

// "/Users/me/code/myapp" -> "myapp"; the leaf is enough to tell projects apart
// in the task list without showing the whole path.
export function lastPathComponent(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? p
}

// The page title: the open project's leaf, then the time filter and view when
// they aren't the defaults ("lander • Today • Unread").
export function pageTitle(
  projectPath: string | undefined,
  timeFilter: TimeFilter,
  view: TaskView,
): string {
  const parts = [
    projectPath ? lastPathComponent(projectPath) : '',
    timeFilter === DEFAULT_TIME_FILTER ? '' : TIME_FILTER_LABELS[timeFilter],
    view === DEFAULT_VIEW ? '' : VIEW_LABELS[view],
  ].filter(Boolean)
  return parts.length ? parts.join(' • ') : 'lander'
}

// Abbreviate a token count for the compact corner readout: exact below 1,000,
// then whole "k" up to a million ("35k"), then whole "M" beyond ("4M").
export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${Math.round(n / 1_000_000)}M`
}

// An elapsed span for the time readouts, in at most two terms and never in a
// unit finer than the leading one earns: "12s", "1m 23s", "1h 23m". Seconds are
// noise beside an hour, so they are dropped rather than shown as a third term.
// The trailing term is kept even at zero ("1m 0s") so the readout's width
// doesn't jump as a turn crosses a boundary.
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// A longer span in words, to the nearest minute: "15 minutes", "2 hours",
// "2 hours, 10 minutes".
export function formatHoursMinutes(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (!h) return unit(m, 'minute')
  return m ? `${unit(h, 'hour')}, ${unit(m, 'minute')}` : unit(h, 'hour')
}

// A dollar cost: two decimals up to $100 ("$0.07",
// "$1.23"), then whole dollars beyond ("$1,204") where the cents are noise.
export function formatCost(n: number): string {
  if (n < 100) return `$${n.toFixed(2)}`
  return `$${Math.round(n).toLocaleString()}`
}

// A clock time like "3:45 PM" for when a window resets. The upstream reset
// moment carries sub-second jitter around its true boundary (e.g. the 03:00:00
// reset arrives as anything from 02:59:59.98 to 03:00:00.8), so round to the
// nearest minute rather than truncating — otherwise the readout flickers
// between adjacent minutes (2:59 ↔ 3:00) as the value straddles the boundary.
export function formatResetTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  d.setSeconds(d.getSeconds() + 30)
  d.setSeconds(0, 0)
  return formatClock(d)
}

// A wedged task's session-limit reset time, formatted as a clock time, but only
// while it's still in the future — the moment a retry should wait for rather than
// firing into the same limit. Undefined once the limit has lifted (so the retry
// button reverts to retrying immediately) or when the wedge wasn't rate-limited.
export function retryResetTime(retry?: { resetsAt?: string }): string | undefined {
  const at = retry?.resetsAt
  if (!at || Date.parse(at) <= Date.now()) return undefined
  return formatResetTime(at)
}

// An option's display label, appending its scheduled clock time while that time
// is still in the future (e.g. "Retry when the limit resets (3:00 PM)"); once
// past, the option answers immediately and the bare label reads right. This is
// the retry bar's old reset-time logic, generalized to any at-carrying option.
export function askOptionLabel(opt: AskOption): string {
  const clock = retryResetTime({ resetsAt: opt.at })
  return clock ? `${opt.label} (${clock})` : opt.label
}
