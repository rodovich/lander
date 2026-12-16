import { describe, it, expect } from 'vitest'
import { buildTaskRows } from './taskRows'
import type { TaskWithProject, TaskView, TimeFilter } from './types'
import type { TaskMatches } from '../shared/conversationSearch'

// A fixed "now" mid-week (Wednesday June 24, 2026, local time) so today/week/
// older bucketing is deterministic. Task times are built relative to it.
const NOW = new Date(2026, 5, 24, 12, 0, 0)
const at = (daysAgo: number, hour = 9) => {
  const d = new Date(2026, 5, 24 - daysAgo, hour, 0, 0)
  return d.toISOString()
}

let seq = 0
const task = (over: Partial<TaskWithProject> = {}): TaskWithProject => ({
  id: `t${seq++}`,
  agent: 'claude',
  title: `Task ${seq}`,
  status: 'paced',
  createdAt: at(0),
  projectSlug: 'proj',
  ...over,
})

const build = (
  tasks: TaskWithProject[],
  over: Partial<{
    view: TaskView
    timeFilter: TimeFilter
    query: string
    matches: Map<string, TaskMatches> | null
    stickyUnread: Set<string>
  }> = {},
) =>
  buildTaskRows(tasks, {
    view: 'inbox',
    timeFilter: 'any',
    query: '',
    matches: null,
    stickyUnread: new Set(),
    now: NOW,
    ...over,
  })

// Render rows as short tags so order assertions stay readable:
// "s:riding" (status header), "d:today" (date subheader), task id.
const tags = (shape: ReturnType<typeof buildTaskRows>) =>
  shape.taskRows.map((r) =>
    r.kind === 'status'
      ? `s:${r.status}`
      : r.kind === 'date'
        ? `d:${r.category}`
        : r.task.id,
  )

describe('managed children', () => {
  const parent = () => task({ id: 'boss', status: 'paced' })
  const child = (over: Partial<TaskWithProject>) =>
    task({ spawnedBy: 'boss', managed: true, ...over })

  it('leaves them out of the list, under their parent in list order', () => {
    const shape = build([
      parent(),
      child({ id: 'old', status: 'landed', updatedAt: at(1) }),
      child({ id: 'busy', status: 'riding' }),
      child({ id: 'new', status: 'landed', updatedAt: at(0) }),
    ])
    expect(tags(shape)).toEqual(['s:paced', 'boss'])
    expect(shape.families.childrenOf.get('proj/boss')?.map((t) => t.id)).toEqual([
      'busy',
      'new',
      'old',
    ])
  })

  it('leaves out a wedged one too', () => {
    const tasks = [parent(), child({ id: 'stuck', status: 'wedged' })]
    expect(tags(build(tasks))).toEqual(['s:paced', 'boss'])
  })

  it('leaves them out of search results, by title or conversation', () => {
    const tasks = [
      parent(),
      child({ id: 'named', title: 'needle in the title' }),
      child({ id: 'said' }),
      task({ id: 'own', title: 'needle of its own' }),
      task({ id: 'heard' }),
    ]
    const matches = new Map([
      ['proj/said', { count: 1, list: [] }],
      ['proj/heard', { count: 1, list: [] }],
    ])
    const shape = build(tasks, { query: 'needle', matches })
    expect(shape.orderedTasks.map((t) => t.id).sort()).toEqual(['heard', 'own'])
  })

  it('lists a handed-off child, or one whose parent is not loaded', () => {
    const tasks = [
      parent(),
      task({ id: 'handed', spawnedBy: 'boss' }),
      child({ id: 'orphan', spawnedBy: 'gone' }),
    ]
    expect(tags(build(tasks)).filter((t) => !t.startsWith('s:')).sort()).toEqual([
      'boss',
      'handed',
      'orphan',
    ])
  })
})

describe('buildTaskRows', () => {
  it('orders status groups wedged, riding, paced, landed', () => {
    const shape = build([
      task({ id: 'a', status: 'landed' }),
      task({ id: 'b', status: 'paced' }),
      task({ id: 'c', status: 'wedged' }),
      task({ id: 'd', status: 'riding' }),
    ])
    expect(shape.orderedTasks.map((t) => t.id)).toEqual(['c', 'd', 'b', 'a'])
    expect(tags(shape)).toEqual([
      's:wedged', 'c',
      's:riding', 'd',
      's:paced', 'b',
      's:landed', 'a',
    ])
  })

  it('keeps recency order within a status and ranks unknown statuses ahead of landed', () => {
    const shape = build([
      task({ id: 'new', status: 'paced', updatedAt: at(0) }),
      task({ id: 'old', status: 'paced', updatedAt: at(1) }),
      task({ id: 'odd', status: 'mystery', updatedAt: at(0) }),
      task({ id: 'done', status: 'landed', updatedAt: at(0) }),
    ])
    expect(shape.orderedTasks.map((t) => t.id)).toEqual([
      'new', 'old', 'odd', 'done',
    ])
  })

  it('marks only the first header `first` and indexes task rows into orderedTasks', () => {
    const shape = build([
      task({ id: 'a', status: 'riding' }),
      task({ id: 'b', status: 'landed' }),
    ])
    const headers = shape.taskRows.filter((r) => r.kind === 'status')
    expect(headers.map((h) => h.kind === 'status' && h.first)).toEqual([
      true,
      false,
    ])
    const rows = shape.taskRows.filter((r) => r.kind === 'task')
    for (const r of rows) {
      if (r.kind !== 'task') continue
      expect(shape.orderedTasks[r.index].id).toBe(r.task.id)
    }
  })

  it('splits a status into date subheaders only when it spans multiple buckets', () => {
    const shape = build([
      task({ id: 'today1', status: 'landed', updatedAt: at(0) }),
      task({ id: 'today2', status: 'landed', updatedAt: at(0, 8) }),
      task({ id: 'week', status: 'landed', updatedAt: at(2) }),
      task({ id: 'single', status: 'paced', updatedAt: at(0) }),
    ])
    expect(tags(shape)).toEqual([
      's:paced', 'single',
      's:landed', 'd:today', 'today1', 'today2', 'd:week', 'week',
    ])
    // Each header carries the tasks under it: a split status all of its own,
    // each date subheader just its bucket's.
    const headers = shape.taskRows.flatMap((r) =>
      r.kind === 'task'
        ? []
        : [
            `${r.kind === 'status' ? `s:${r.status}${r.split ? '/split' : ''}` : `d:${r.category}`}` +
              `=${r.tasks.map((t) => t.id).join(',')}`,
          ],
    )
    expect(headers).toEqual([
      's:paced=single',
      's:landed/split=today1,today2,week',
      'd:today=today1,today2',
      'd:week=week',
    ])
  })

  it('filters by the time window', () => {
    const tasks = [
      task({ id: 'today', updatedAt: at(0) }),
      task({ id: 'week', updatedAt: at(2) }), // Monday — this week
      task({ id: 'older', updatedAt: at(7) }), // last week
    ]
    expect(build(tasks, { timeFilter: 'today' }).orderedTasks.map((t) => t.id))
      .toEqual(['today'])
    expect(build(tasks, { timeFilter: 'week' }).orderedTasks.map((t) => t.id))
      .toEqual(['today', 'week'])
    expect(build(tasks, { timeFilter: 'older' }).orderedTasks.map((t) => t.id))
      .toEqual(['older'])
    expect(build(tasks, { timeFilter: 'any' }).orderedTasks).toHaveLength(3)
  })

  it('falls back to createdAt for the time filter and keeps unparseable times', () => {
    const tasks = [
      task({ id: 'created-old', createdAt: at(9) }),
      task({ id: 'garbled', createdAt: 'not-a-date' }),
    ]
    expect(build(tasks, { timeFilter: 'today' }).orderedTasks.map((t) => t.id))
      .toEqual(['garbled'])
  })

  it('matches the query against titles, case-insensitively', () => {
    const tasks = [
      task({ id: 'hit', title: 'Fix the Parser' }),
      task({ id: 'miss', title: 'Deploy docs' }),
    ]
    expect(build(tasks, { query: 'parser' }).orderedTasks.map((t) => t.id))
      .toEqual(['hit'])
  })

  it('keeps the tasks the conversation search matched, with their matches', () => {
    const found = { count: 1, list: [{ itemId: 'm0', occurrence: 0, snippet: 'parser' }] }
    const tasks = [
      task({ id: 'hit', title: 'Untitled' }),
      task({ id: 'miss', title: 'Untitled' }),
    ]
    const shape = build(tasks, {
      query: 'parser',
      matches: new Map([['proj/hit', found]]),
    })
    expect(shape.orderedTasks.map((t) => t.id)).toEqual(['hit'])
    expect(shape.taskRows.find((r) => r.kind === 'task')).toMatchObject({
      matches: found,
    })
  })

  it('ignores conversation matches once the search box is cleared', () => {
    const found = { count: 1, list: [] }
    const shape = build([task({ id: 'a' }), task({ id: 'b' })], {
      matches: new Map([['proj/a', found]]),
    })
    expect(shape.orderedTasks).toHaveLength(2)
    expect(shape.taskRows.some((r) => r.kind === 'task' && r.matches)).toBe(false)
  })

  it('unread view keeps unread tasks and sticky-held read ones', () => {
    const tasks = [
      // readThrough behind the latest event → unread.
      task({
        id: 'unread',
        readThrough: at(1),
        items: [{ id: 'e1', at: at(0), kind: 'event', eventKind: 'notified' }],
      }),
      task({ id: 'read', readThrough: at(0) }),
      task({ id: 'held', readThrough: at(0) }),
    ]
    expect(
      build(tasks, { view: 'unread', stickyUnread: new Set(['proj/held']) })
        .orderedTasks.map((t) => t.id),
    ).toEqual(['unread', 'held'])
  })

  it('starred view keeps starred tasks, managed children included', () => {
    const tasks = [
      task({ id: 'boss', starred: true }),
      task({ id: 'kid', spawnedBy: 'boss', managed: true, starred: true }),
      task({ id: 'plain' }),
    ]
    expect(build(tasks, { view: 'starred' }).orderedTasks.map((t) => t.id).sort())
      .toEqual(['boss', 'kid'])
  })

  it('also lists starred tasks in a leading section, newest first across statuses', () => {
    const shape = build([
      task({ id: 'boss', status: 'paced', updatedAt: at(2) }),
      task({ id: 'old-landed', status: 'landed', updatedAt: at(1), starred: true }),
      task({ id: 'kid', spawnedBy: 'boss', managed: true, starred: true, status: 'riding', updatedAt: at(0, 8) }),
      task({ id: 'wedged', status: 'wedged', updatedAt: at(3), starred: true }),
      task({ id: 'plain', status: 'wedged', updatedAt: at(0) }),
    ])
    // The managed child stays out of the status sections, as unstarred.
    expect(tags(shape)).toEqual([
      's:starred', 'kid', 'old-landed', 'wedged',
      's:wedged', 'd:today', 'plain', 'd:week', 'wedged',
      's:paced', 'boss',
      's:landed', 'old-landed',
    ])
    const rows = shape.taskRows.filter((r) => r.kind === 'task')
    expect(rows.map((r) => r.kind === 'task' && r.compact)).toEqual([
      true, true, true, false, false, false, false,
    ])
    const keys = shape.taskRows.map((r) => r.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const r of rows) {
      if (r.kind === 'task') expect(shape.orderedTasks[r.index].id).toBe(r.task.id)
    }
    const headers = shape.taskRows.filter((r) => r.kind === 'status')
    expect(headers.map((h) => h.kind === 'status' && h.first)).toEqual([
      true, false, false, false,
    ])
    expect(shape.starredCount).toBe(3)
    expect(shape.statusCounts).toEqual([['landed', 1], ['paced', 1], ['wedged', 2]])
  })

  it('lists search matches only under the status-section copy of a starred task', () => {
    const shape = build([task({ id: 'a', starred: true })], {
      query: 'needle',
      matches: new Map([['proj/a', { count: 1, list: [] }]]),
    })
    const rows = shape.taskRows.filter((r) => r.kind === 'task')
    expect(rows.map((r) => r.kind === 'task' && !!r.matches)).toEqual([false, true])
  })

  it('starred view groups its tasks by status, with no starred section', () => {
    const shape = build([task({ id: 'a', starred: true })], { view: 'starred' })
    expect(tags(shape)).toEqual(['s:paced', 'a'])
    expect(shape.starredCount).toBe(0)
  })

  it('keeps equal ids from different projects as distinct rows', () => {
    const tasks = [
      task({ id: 'same', projectSlug: 'one' }),
      task({ id: 'same', projectSlug: 'two' }),
    ]
    const rows = build(tasks).taskRows.filter((row) => row.kind === 'task')
    expect(rows.map((row) => row.key)).toEqual(['one/same', 'two/same'])
  })

  it('re-sorts a list left out of recency order, so no date bucket reopens', () => {
    // A settled status write puts the server's task — its updatedAt bumped to
    // now — back in the slot it held while older. Grouped in that order, the
    // landed group would close `today`, open `older`, then reopen `today`,
    // giving two subheaders the same row key.
    const shape = build([
      task({ id: 'newest', status: 'landed', updatedAt: at(0) }),
      task({ id: 'stale-slot', status: 'landed', updatedAt: at(9) }),
      task({ id: 'just-landed', status: 'landed', updatedAt: at(0, 10) }),
    ])
    expect(tags(shape)).toEqual([
      's:landed',
      'd:today', 'just-landed', 'newest',
      'd:older', 'stale-slot',
    ])
    const keys = shape.taskRows.map((r) => r.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('sorts an unparseable time to the back, with the bucket it falls in', () => {
    const shape = build([
      task({ id: 'garbled', status: 'landed', createdAt: 'not-a-date' }),
      task({ id: 'today', status: 'landed', updatedAt: at(0) }),
    ])
    expect(tags(shape)).toEqual([
      's:landed', 'd:today', 'today', 'd:older', 'garbled',
    ])
  })

  it('counts statuses in reverse list order', () => {
    const shape = build([
      task({ id: 'a', status: 'wedged' }),
      task({ id: 'b', status: 'landed' }),
      task({ id: 'c', status: 'landed' }),
    ])
    expect(shape.statusCounts).toEqual([
      ['landed', 2],
      ['wedged', 1],
    ])
  })
})
