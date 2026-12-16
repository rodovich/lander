import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ComponentProps } from 'react'
import { TaskList } from './taskList'
import { buildTaskRows } from './taskRows'
import { taskKeyOf } from './taskRef'
import type { TaskWithProject } from './types'
import type { TaskMatches } from '../shared/conversationSearch'

// A fixed "now" (Wednesday June 24, 2026, local time) keeps date bucketing
// deterministic, matching taskRows.test.ts.
const NOW = new Date(2026, 5, 24, 12, 0, 0)
const at = (daysAgo: number, hour = 9) =>
  new Date(2026, 5, 24 - daysAgo, hour, 0, 0).toISOString()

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

const render = (
  tasks: TaskWithProject[],
  over: Partial<ComponentProps<typeof TaskList>> = {},
  view: 'inbox' | 'unread' | 'archived' | 'starred' = 'inbox',
  query = '',
  matches: Map<string, TaskMatches> | null = null,
) => {
  const shape = buildTaskRows(tasks, {
    view,
    timeFilter: 'any',
    query,
    matches,
    stickyUnread: new Set(),
    now: NOW,
  })
  return renderToStaticMarkup(
    <TaskList
      shape={shape}
      tasksEmpty={tasks.length === 0}
      hasProjects={true}
      view={view}
      setView={() => {}}
      timeFilter="any"
      setTimeFilter={() => {}}
      filter={query}
      setFilter={() => {}}
      selected={null}
      appTasks={new Set()}
      onSelect={() => {}}
      onFocusChange={() => {}}
      onTaskAction={() => {}}
      onArchiveSection={() => {}}
      onOpenMatch={() => {}}
      onRequestMatches={() => {}}
      {...over}
    />,
  )
}

describe('TaskList empty states', () => {
  it('distinguishes an empty inbox from an all-filtered one', () => {
    expect(render([])).toContain('No tasks yet')
    const html = render([task({ title: 'Deploy' })], {}, 'inbox', 'zzz')
    expect(html).toContain('No matching tasks')
    expect(html).not.toContain('No tasks yet')
  })

  it('shows a bare spinner while loading instead of an empty message', () => {
    const html = render([], { loading: true })
    expect(html).toContain('class="spinner"')
    expect(html).not.toContain('No tasks yet')
    expect(html).not.toContain('No matching tasks')
  })
})

describe('TaskList filters', () => {
  const triggers = (html: string) => html.split('filter-menu-trigger').length - 1

  it('shows both filters as menus at their defaults', () => {
    const html = render([task()])
    expect(triggers(html)).toBe(2)
    expect(html).not.toContain('filter-chip')
  })

  it('turns each filter off its default into a clearable chip', () => {
    const html = render([task({ archived: true })], { timeFilter: 'week' }, 'archived')
    expect(triggers(html)).toBe(0)
    expect(html).toContain('aria-label="Clear Archived"')
    expect(html).toContain('aria-label="Clear This week"')
  })
})

describe('TaskList roving tabindex', () => {
  it('makes only the selected row Tab-reachable', () => {
    const html = render(
      [task({ id: 'a' }), task({ id: 'b' }), task({ id: 'c' })],
      { selected: 'proj/b' },
    )
    expect(html.split('tabindex="0"').length - 1).toBe(1)
    expect(html.split('tabindex="-1"').length - 1).toBe(2)
    expect(html).toContain('aria-selected="true"')
  })

  it('falls back to the first row when nothing is selected', () => {
    const html = render([task({ id: 'a' }), task({ id: 'b' })])
    expect(html.split('tabindex="0"').length - 1).toBe(1)
  })
})

describe('TaskList schedule indicators', () => {
  it('shows the clock for a scheduled launch, an await, and a deferred send', () => {
    expect(render([task({ scheduledFor: at(-1) })])).toContain(
      'aria-label="Scheduled"',
    )
    expect(render([task({ waitingFor: ['other'] })])).toContain(
      'aria-label="Awaiting"',
    )
    // A plain deferred send (deliverAt, no relaunch flag) — the case that once
    // regressed to no indicator at all.
    expect(
      render([task({ scheduledMessages: [{ deliverAt: at(-1) }] })]),
    ).toContain('aria-label="Scheduled"')
    expect(
      render([task({ scheduledMessages: [{ waitFor: ['other'] }] })]),
    ).toContain('aria-label="Awaiting"')
  })

  it('shows the repeat arrow only for a repeating relaunch', () => {
    const html = render([
      task({ scheduledMessages: [{ deliverAt: at(-1), repeat: { every: 5 } }] }),
    ])
    expect(html).toContain('aria-label="Repeats"')
    expect(render([task({})])).not.toContain('aria-label="Repeats"')
  })

  it('shows no clock on a plain task, and the spinner while riding', () => {
    const plain = render([task({})])
    expect(plain).not.toContain('scheduled-clock')
    expect(render([task({ status: 'riding' })])).toContain('riding-spinner')
  })
})

describe('TaskList row badges', () => {
  it('marks archived and unread rows', () => {
    const html = render([
      task({ archived: true }),
      // readThrough behind the latest event → unread dot.
      task({
        readThrough: at(1),
        items: [{ id: 'e1', at: at(0), kind: 'event', eventKind: 'notified' }],
      }),
    ])
    expect(html).toContain('task-archived-tag')
    expect(html).toContain('unseen-dot')
  })

  it('shows the app icon only on tasks with a running app', () => {
    const withApp = task()
    const html = render([withApp, task()], {
      appTasks: new Set([taskKeyOf(withApp)]),
    })
    expect(html.match(/aria-label="App"/g)).toHaveLength(1)
  })
})

describe('TaskList search matches', () => {
  const found = (count: number, ...snippets: string[]): TaskMatches => ({
    count,
    list: snippets.map((snippet, i) => ({ itemId: `m${i}`, occurrence: 0, snippet })),
  })

  it('marks the query in the title and lists conversation matches under the row', () => {
    const html = render(
      [task({ id: 'a', title: 'Permission audit' }), task({ id: 'b', title: 'Other' })],
      {},
      'inbox',
      'permission',
      new Map([['proj/b', found(1, 'needs permissioning first')]]),
    )
    expect(html).toContain('<mark class="text-highlight">Permission</mark> audit')
    expect(html).toContain('needs <mark class="text-highlight">permission</mark>ing first')
    // Only the conversation match gets a subrow; the title match has none.
    expect(html.split('class="list-subrow"').length - 1).toBe(1)
    expect(html).toContain('list-subrow-end')
  })

  it('shows the matches listed, then a link to the rest', () => {
    const html = render(
      [task({ id: 'a' })],
      {},
      'inbox',
      'hit',
      new Map([['proj/a', found(5, 'hit 0', 'hit 1', 'hit 2')]]),
    )
    expect(html.split('class="list-subrow"').length - 1).toBe(3)
    expect(html).toContain('class="list-subrow link"')
    expect(html).toContain('Show 2 more')
  })

  it('lists nothing under the rows when not searching', () => {
    const html = render(
      [task({ id: 'a' })],
      {},
      'inbox',
      '',
      new Map([['proj/a', found(1, 'anything')]]),
    )
    expect(html).not.toContain('list-subrow')
    expect(html).not.toContain('text-highlight')
  })
})

describe('TaskList section headers', () => {
  it('splits a multi-bucket status into date subheaders and counts its chips', () => {
    const html = render([
      task({ status: 'landed', updatedAt: at(0) }),
      task({ status: 'landed', updatedAt: at(2) }),
      task({ status: 'paced', updatedAt: at(0) }),
    ])
    // paced outranks landed, so the landed header is not `first`.
    expect(html).toContain('task-group-header status landed split')
    expect(html).toContain('task-group-header status paced first')
    expect(html).toContain('task-group-header date landed')
    // The count chips row renders one chip per status present.
    expect(html.split('task-count-num').length - 1).toBe(2)
  })

  it('counts starred tasks at the strip end and lists them on one line with a kebab', () => {
    const html = render([
      task({ title: 'Pinned', status: 'wedged', starred: true }),
      task({ status: 'paced' }),
    ])
    expect(html).toContain('aria-label="1 starred"')
    expect(html).toContain('task-group-header status starred first')
    expect(html).toContain('task-item wedged compact')
    expect(html.split('class="task-menu"').length - 1).toBe(3)
  })

  it('offers no archive menu on riding or starred sections or in the archived view', () => {
    expect(render([task({ status: 'riding' })])).not.toContain('section-menu')
    // The starred task's landed section keeps its menu; the Starred one has none.
    expect(
      render([task({ status: 'landed', starred: true })]).split('section-menu').length - 1,
    ).toBe(1)
    expect(
      render([task({ status: 'landed', archived: true })], {}, 'archived'),
    ).not.toContain('section-menu')
    expect(render([task({ status: 'landed' })])).toContain('section-menu')
  })

  // The Starred view lists a starred managed task in the sections, but it moves
  // only with the task managing it.
  it('offers no archive menu on a section holding only managed tasks', () => {
    const parent = task({ id: 'p', title: 'Parent', status: 'paced' })
    const child = task({
      id: 'c', title: 'Child', status: 'landed', managed: true, spawnedBy: 'p', starred: true,
    })
    const html = render([parent, child], {}, 'starred')
    expect(html).toContain('task-group-header status landed')
    expect(html).not.toContain('section-menu')
  })
})
