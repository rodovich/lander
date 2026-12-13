import { Fragment, memo, useEffect, useRef } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import {
  DATE_CATEGORY_LABELS,
  DEFAULT_TIME_FILTER,
  DEFAULT_VIEW,
  TIME_FILTER_LABELS,
  VIEW_LABELS,
} from './format'
import { HighlightedText } from './highlightedText'
import { StarIcon } from './iconButton'
import { ListSubrow } from './listSubrow'
import { FilterMenu, SectionActionsMenu } from './menus'
import { canArchive, type TaskAction } from './taskActions'
import { tick } from './perf'
import { taskKeyOf } from './taskRef'
import { TaskRow } from './taskRow'
import type { TaskListShape, TaskRow as ListRow } from './taskRows'
import type { TaskView, TaskWithProject, TimeFilter } from './types'
import type { ConversationMatch } from '../shared/conversationSearch'

const TASK_VIEWS: TaskView[] = ['inbox', 'starred', 'unread', 'archived']
const TIME_FILTERS: TimeFilter[] = ['today', 'week', 'older', 'any']

// How many more of a task's search matches each "Show N more" adds.
const MATCHES_MORE = 20

const SECTION_SCROLL_MS = 150

// A sticky header over a run of tasks: a status, or a date bucket within a
// status split into dates. Faint rules bracket each contiguous run of task rows
// around the headers. The header→tasks rule (rule-below) rides on the header so
// it pins with it in sticky mode. The tasks→header rule rides in the flow just
// above the header as its own <li>, so it scrolls up and out of view as the
// header pins (no separator between stacked sticky headers) and keeps clear of
// the header text below it.
function SectionHeader({
  row,
  ruleAbove,
  ruleBelow,
  archivable,
  onArchiveSection,
  anchorRef,
}: {
  row: Exclude<ListRow, { kind: 'task' }>
  ruleAbove: boolean
  ruleBelow: boolean
  // False in the archived view, which is already the archive.
  archivable: boolean
  onArchiveSection: (targets: TaskWithProject[]) => void
  // A status header's scroll anchor, for the count chips (see TaskList).
  anchorRef: (el: HTMLLIElement | null) => void
}) {
  const split = row.kind === 'status' && row.split
  const starred = row.kind === 'status' && row.status === 'starred'
  // The archive menu rides the leaf header — a date subheader, or a status
  // that isn't broken out into dates — and archives the tasks under it that
  // canArchive offers, each with the tasks it manages. The Starred section's
  // tasks are archived from their status sections instead.
  const targets = row.tasks.filter(canArchive)
  const menu = archivable && !split && !starred && targets.length > 0
  return (
    <>
      {row.kind === 'status' && (
        <li
          ref={anchorRef}
          className={'task-section-anchor' + (row.first ? ' first' : '')}
          role="presentation"
          aria-hidden="true"
        />
      )}
      {ruleAbove && (
        <li className="task-rule" role="presentation" aria-hidden="true" />
      )}
      <li
        role="presentation"
        className={
          `task-group-header ${row.kind} ${row.status}` +
          (row.first ? ' first' : '') +
          (split ? ' split' : '') +
          (ruleBelow ? ' rule-below' : '')
        }
      >
        {starred && <StarIcon filled size={13} />}
        <span className="task-group-label">
          {row.kind === 'status' ? row.status : DATE_CATEGORY_LABELS[row.category]}
        </span>
        {menu && (
          <SectionActionsMenu
            count={targets.length}
            onArchive={() => onArchiveSection(targets)}
          />
        )}
      </li>
    </>
  )
}

// The sidebar's task list: the toolbar (status-count chips, search), the rows
// with their sticky status/date headers, section scroll anchors, and the
// roving-tabindex keyboard navigation. Renders the shape buildTaskRows
// derived; owns only DOM concerns (refs, focus, scrolling). Memoized: the
// shape is useMemo'd upstream, so scroll flips and other unrelated App state
// leave this pane still.
export const TaskList = memo(function TaskList({
  shape,
  loading = false,
  tasksEmpty,
  hasProjects,
  view,
  setView,
  timeFilter,
  setTimeFilter,
  filter,
  setFilter,
  selected,
  appTasks,
  onSelect,
  onFocusChange,
  onTaskAction,
  onArchiveSection,
  onOpenMatch,
  onRequestMatches,
}: {
  shape: TaskListShape
  loading?: boolean
  // Whether the unfiltered task list is empty (distinguishes "No tasks yet"
  // from "No matching tasks").
  tasksEmpty: boolean
  hasProjects: boolean
  view: TaskView
  setView: Dispatch<SetStateAction<TaskView>>
  timeFilter: TimeFilter
  setTimeFilter: Dispatch<SetStateAction<TimeFilter>>
  filter: string
  setFilter: Dispatch<SetStateAction<string>>
  selected: string | null
  appTasks: Set<string>
  onSelect: (id: string, projectSlug: string) => void
  // Whether DOM focus rests on a row inside the list (see useViewingState).
  onFocusChange: (focused: boolean) => void
  onTaskAction: (task: TaskWithProject, action: TaskAction) => void
  onArchiveSection: (targets: TaskWithProject[]) => void
  // Opens a task at one of its search matches.
  onOpenMatch: (task: TaskWithProject, match: ConversationMatch) => void
  // Asks the search to list up to `limit` of a task's matches.
  onRequestMatches: (task: TaskWithProject, limit: number) => void
}) {
  // Opt-in profiling (see perf.ts): count re-renders of the list pane
  // separately from App's own churn.
  tick('TaskList.render')
  const {
    orderedTasks,
    taskRows,
    statusCounts,
    starredCount,
    todayStart,
    query,
    families,
  } = shape

  const searchInputRef = useRef<HTMLInputElement>(null)

  // Cmd/Ctrl+Shift+F focuses the task search field.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        const el = searchInputRef.current
        el?.focus()
        el?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Roving-tabindex bookkeeping: the selected row is the one reachable with
  // Tab, and arrow keys move DOM focus through the stops — every task row and,
  // while searching, the match rows under it — in list order. Stops are
  // numbered during render.
  const stopRefs = useRef<(HTMLLIElement | null)[]>([])
  const stopCountRef = useRef(0)
  // After "Show N more", the task whose newly listed matches should take focus
  // once they arrive: the first of them, at index `from` in its match list.
  const pendingFocusRef = useRef<{
    key: string
    query: string
    from: number
  } | null>(null)
  let arrivedStop: number | null = null
  useEffect(() => {
    if (arrivedStop == null) return
    stopRefs.current[arrivedStop]?.focus()
    pendingFocusRef.current = null
  })
  const taskListRef = useRef<HTMLUListElement>(null)

  // A zero-height, non-sticky anchor sits just before each status header, keyed
  // by status, so the count chips can scroll its section to the top. We can't
  // measure the header itself: the headers all share top:0, so a header you've
  // scrolled past stays pinned at the top and reports its pinned position, not
  // where its section begins. The static anchor always reports its true layout
  // position, so the rect delta to the list top is correct scrolling either way.
  const sectionAnchorRefs = useRef<Map<string, HTMLLIElement>>(new Map())
  const scrollFrameRef = useRef(0)
  function scrollToStatus(status: string) {
    const anchor = sectionAnchorRefs.current.get(status)
    const list = taskListRef.current
    if (!anchor || !list) return
    const from = list.scrollTop
    const delta =
      anchor.getBoundingClientRect().top - list.getBoundingClientRect().top
    // Animated by hand because scrollTo's behavior: 'smooth' can't be given a
    // duration.
    cancelAnimationFrame(scrollFrameRef.current)
    let start: number | undefined
    const step = (now: number) => {
      start ??= now
      const progress = Math.min((now - start) / SECTION_SCROLL_MS, 1)
      list.scrollTop = from + delta * (1 - (1 - progress) ** 3)
      if (progress < 1) scrollFrameRef.current = requestAnimationFrame(step)
    }
    scrollFrameRef.current = requestAnimationFrame(step)
  }
  const selectedIndex = orderedTasks.findIndex((t) => taskKeyOf(t) === selected)
  const rovingIndex = selectedIndex >= 0 ? selectedIndex : 0

  function focusStop(stop: number) {
    const clamped = Math.max(0, Math.min(stopCountRef.current - 1, stop))
    stopRefs.current[clamped]?.focus()
  }

  function onStopKeyDown(
    e: React.KeyboardEvent<HTMLLIElement>,
    stop: number,
    activate: () => void,
  ) {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        focusStop(stop + 1)
        break
      case 'ArrowUp':
        e.preventDefault()
        focusStop(stop - 1)
        break
      case 'Home':
        e.preventDefault()
        focusStop(0)
        break
      case 'End':
        e.preventDefault()
        focusStop(stopCountRef.current - 1)
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        activate()
        break
    }
  }

  // Numbered as the rows render below; the effect reads the final count.
  let stops = 0
  useEffect(() => {
    stopCountRef.current = stops
    stopRefs.current.length = stops
  })

  return (
    <>
      <div className="task-toolbar">
        <input
          ref={searchInputRef}
          type="search"
          className="task-search"
          placeholder="Search tasks (⌘⇧F)"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="task-filters">
          <FilterMenu
            label="View"
            value={view}
            defaultValue={DEFAULT_VIEW}
            onChange={setView}
            options={TASK_VIEWS.map((v) => ({ value: v, label: VIEW_LABELS[v] }))}
          />
          <FilterMenu
            label="Time"
            value={timeFilter}
            defaultValue={DEFAULT_TIME_FILTER}
            onChange={setTimeFilter}
            options={TIME_FILTERS.map((t) => ({
              value: t,
              label: TIME_FILTER_LABELS[t],
            }))}
          />
        </div>
      </div>
      {hasProjects && (statusCounts.length > 0 || starredCount > 0) && (
        <div className="task-counts">
          {statusCounts.map(([status, count]) => (
            <button
              key={status}
              type="button"
              className={'task-count ' + status}
              onClick={() => scrollToStatus(status)}
            >
              <span className="task-count-num">{count}</span> {status}
            </button>
          ))}
          {starredCount > 0 && (
            <button
              type="button"
              className="task-count starred"
              aria-label={`${starredCount} starred`}
              onClick={() => scrollToStatus('starred')}
            >
              <span className="task-count-num">{starredCount}</span>
              <StarIcon filled size={11} />
            </button>
          )}
        </div>
      )}
      <ul
        ref={taskListRef}
        className="task-list"
        role="listbox"
        aria-label="Tasks"
        onFocus={() => onFocusChange(true)}
        onBlur={(e) => {
          // focusout bubbles, so this fires when focus hops between rows too;
          // only count it as leaving when the new target is outside the list
          // (a text field, another pane, or — with a null target — the window).
          if (!e.currentTarget.contains(e.relatedTarget as Node | null))
            onFocusChange(false)
        }}
      >
        {loading && (
          <li className="empty" role="status" aria-label="Loading">
            <div className="spinner" aria-hidden />
          </li>
        )}
        {!loading && tasksEmpty && (
          <li className="empty" role="presentation">No tasks yet</li>
        )}
        {!loading && !tasksEmpty && orderedTasks.length === 0 && (
          <li className="empty" role="presentation">No matching tasks</li>
        )}
        {taskRows.map((row, ri) => {
          // Faint rules bracket each contiguous run of task rows around the
          // headers. The header→tasks rule (rule-below) rides on the header so it
          // pins with it in sticky mode. The tasks→header rule rides in the flow
          // just above the header as its own <li>, so it scrolls up and out of
          // view as the header pins (no separator between stacked sticky headers)
          // and keeps clear of the header text below it.
          const prevIsTask = ri > 0 && taskRows[ri - 1].kind === 'task'
          const nextIsTask =
            ri < taskRows.length - 1 && taskRows[ri + 1].kind === 'task'
          if (row.kind !== 'task') {
            return (
              <SectionHeader
                key={row.key}
                row={row}
                ruleAbove={prevIsTask}
                ruleBelow={nextIsTask}
                archivable={view !== 'archived'}
                onArchiveSection={onArchiveSection}
                anchorRef={(el) => {
                  if (el) sectionAnchorRefs.current.set(row.status, el)
                  else sectionAnchorRefs.current.delete(row.status)
                }}
              />
            )
          }
          const { task, index, matches, compact } = row
          const select = () => onSelect(task.id, task.projectSlug)
          const stop = stops++
          // While searching, the task's conversation matches follow it as
          // subrows: the first few, then a link to show more.
          const shown = matches?.list ?? []
          const more = matches
            ? Math.min(matches.count - shown.length, MATCHES_MORE)
            : 0
          const pending = pendingFocusRef.current
          const pendingFocus =
            pending?.key === row.key && pending.query === query ? pending : null
          return (
            <Fragment key={row.key}>
              <TaskRow
                ref={(el) => {
                  stopRefs.current[stop] = el
                }}
                task={task}
                compact={compact}
                selected={taskKeyOf(task) === selected}
                appRunning={appTasks.has(taskKeyOf(task))}
                subtasks={families.childrenOf.get(taskKeyOf(task))}
                parent={families.parentOf.get(taskKeyOf(task))}
                onOpenTask={onSelect}
                tabbable={index === rovingIndex}
                todayStart={todayStart}
                query={query}
                onSelect={select}
                onKeyDown={(e) => onStopKeyDown(e, stop, select)}
                onAction={(action) => onTaskAction(task, action)}
              />
              {shown.map((match, mi) => {
                const matchStop = stops++
                if (pendingFocus?.from === mi) arrivedStop = matchStop
                const open = () => onOpenMatch(task, match)
                return (
                  <ListSubrow
                    key={mi}
                    ref={(el) => {
                      stopRefs.current[matchStop] = el
                    }}
                    onClick={open}
                    onKeyDown={(e) => onStopKeyDown(e, matchStop, open)}
                  >
                    <HighlightedText text={match.snippet} query={query} />
                  </ListSubrow>
                )
              })}
              {more > 0 &&
                (() => {
                  const moreStop = stops++
                  const showMore = () => {
                    pendingFocusRef.current = {
                      key: row.key,
                      query,
                      from: shown.length,
                    }
                    onRequestMatches(task, shown.length + MATCHES_MORE)
                  }
                  return (
                    <ListSubrow
                      link
                      ref={(el) => {
                        stopRefs.current[moreStop] = el
                      }}
                      onClick={showMore}
                      onKeyDown={(e) => onStopKeyDown(e, moreStop, showMore)}
                    >
                      Show {more} more
                    </ListSubrow>
                  )
                })()}
              {shown.length > 0 && (
                <li
                  className="list-subrow-end"
                  role="presentation"
                  aria-hidden="true"
                />
              )}
            </Fragment>
          )
        })}
      </ul>
    </>
  )
})
