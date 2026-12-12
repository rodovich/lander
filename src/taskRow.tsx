import { forwardRef } from 'react'
import { AppIcon } from './appIcon'
import { formatHoursMinutes, formatTaskTime, formatTaskTimeShort } from './format'
import { HighlightedText } from './highlightedText'
import { StarButton } from './iconButton'
import { TaskActionsMenu } from './menus'
import { availableTaskActions } from './taskActions'
import type { TaskAction } from './taskActions'
import { isUnread } from './readMarker'
import { SubtasksChip } from './subtasks'
import type { TaskWithProject } from './types'

function isMenuEvent(event: React.MouseEvent<HTMLLIElement>) {
  return (event.target as Element).closest('button, [role="menu"]') !== null
}

// A clock face: the task has something armed to fire later.
function ClockIcon({ label }: { label: string }) {
  return (
    <svg
      className="scheduled-clock"
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label={label}
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.5 1.5" />
    </svg>
  )
}

// A circular arrow: what's armed will fire again after it does.
function RepeatIcon() {
  return (
    <svg
      className="repeat-arrow"
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label="Repeats"
    >
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  )
}

// The watcher a watching task is waiting on, with its arguments and when it last
// ran in the tooltip.
function WatchLabel({ watch }: { watch: NonNullable<TaskWithProject['watch']> }) {
  const args = Object.entries(watch.args).map(([k, v]) => `${k}=${v}`)
  const checked = `checked ${formatHoursMinutes(Date.now() - Date.parse(watch.lastRunAt))} ago`
  return (
    <span className="task-watch" title={[...args, checked].join('\n')}>
      <ClockIcon label="Watching" />
      watching {watch.watcher}
    </span>
  )
}

// One task in the sidebar list: its title, where it lives, when it last moved,
// what it's waiting on, and its kebab. A listbox option — the list owns which
// row is selected, which one Tab reaches, and what the arrow keys do; the row
// only reports clicks and keys up to it.
export const TaskRow = forwardRef<
  HTMLLIElement,
  {
    task: TaskWithProject
    // One line: status, title, time, and kebab, with the full time and status
    // in the tooltip.
    compact: boolean
    selected: boolean
    // Lander is running an app started from this task's header.
    appRunning: boolean
    // The tasks this one launched to manage, in list order.
    subtasks?: TaskWithProject[]
    // The task that launched this one to manage it.
    parent?: TaskWithProject
    onOpenTask: (id: string, projectSlug: string) => void
    // Whether Tab reaches this row (the roving tabindex).
    tabbable: boolean
    // Midnight today, which decides whether the time reads as a clock or a date.
    todayStart: number
    // The search query, marked wherever it appears in the title.
    query: string
    onSelect: () => void
    onKeyDown: (e: React.KeyboardEvent<HTMLLIElement>) => void
    onAction: (action: TaskAction) => void
  }
>(function TaskRow(
  {
    task,
    compact,
    selected,
    appRunning,
    subtasks,
    parent,
    onOpenTask,
    tabbable,
    todayStart,
    query,
    onSelect,
    onKeyDown,
    onAction,
  },
  ref,
) {
  const unseen = isUnread(task)
  // Any armed scheduled message — a deferred relaunch, a plain deferred send
  // (`lander send --date/--time/--after`), or a repeating relaunch — shows the
  // clock. Earlier this keyed only off relaunch-flagged messages, so a plain
  // deferred send (deliverAt/waitFor, no relaunch flag) armed no indicator at all.
  const pendingScheduled = task.scheduledMessages?.[0]
  const activityAt = task.updatedAt ?? task.createdAt
  const title = (
    <div className="task-title">
      <HighlightedText text={task.title} query={query} />
    </div>
  )
  const menu = (
    <TaskActionsMenu actions={availableTaskActions(task)} onAction={onAction} />
  )
  return (
    <li
      ref={ref}
      role="option"
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      className={
        'task-item' +
        (selected ? ' selected' : '') +
        ' ' +
        task.status +
        (task.archived ? ' archived' : '') +
        (unseen ? ' unread' : '') +
        (compact ? ' compact' : '')
      }
      onClick={(e) => {
        if (e.detail <= 1) onSelect()
      }}
      onMouseDown={(e) => {
        if (e.button === 0 && e.detail > 1 && !isMenuEvent(e))
          e.preventDefault()
      }}
      onDoubleClick={(e) => {
        if (unseen && !isMenuEvent(e)) onAction('markRead')
      }}
      onKeyDown={onKeyDown}
      title={
        compact
          ? `${task.status} • ${formatTaskTime(activityAt, todayStart)}`
          : undefined
      }
    >
      {compact ? (
        <>
          {task.status === 'riding' ? (
            <span className="riding-spinner" aria-label="Riding" />
          ) : (
            <span className={'status-dot ' + task.status} aria-label={task.status} />
          )}
          {title}
          <span className="task-time">{formatTaskTimeShort(activityAt, todayStart)}</span>
          {menu}
        </>
      ) : (
        <>
          <div className="task-item-main">
            <div className="task-title-row">
              {unseen && (
                <span
                  className="unseen-dot"
                  aria-label="Unviewed updates"
                  title="Unviewed updates"
                />
              )}
              {title}
            </div>
            {task.archived && (
              <div className="task-meta-row">
                <span className="task-archived-tag">archived</span>
              </div>
            )}
            <div className="task-time">
              {formatTaskTime(activityAt, todayStart)}
              {(task.scheduledFor ||
                (task.waitingFor && task.waitingFor.length > 0) ||
                pendingScheduled) && (
                <ClockIcon
                  label={
                    task.scheduledFor || pendingScheduled?.deliverAt
                      ? 'Scheduled'
                      : 'Awaiting'
                  }
                />
              )}
              {task.scheduledMessages?.some((m) => m.repeat) && <RepeatIcon />}
              {task.watch && <WatchLabel watch={task.watch} />}
              {appRunning && <AppIcon />}
              {task.status === 'riding' && (
                <span className="riding-spinner" aria-label="Riding" />
              )}
              <SubtasksChip subtasks={subtasks} todayStart={todayStart} onOpen={onOpenTask} />
              {parent && <span className="task-parent">in {parent.title}</span>}
            </div>
          </div>
          <div className="task-item-controls">
            <StarButton
              starred={!!task.starred}
              onToggle={() => onAction(task.starred ? 'unstar' : 'star')}
            />
            {menu}
          </div>
        </>
      )}
    </li>
  )
})
