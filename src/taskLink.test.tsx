import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Markdown } from './markdown'
import { TaskChip } from './timelineNote'

const ID = 'gqc9qIVd_F'
const NOW = new Date(2026, 7, 21, 16)
const ACTIVITY = new Date(2026, 7, 21, 15, 45)
const OLDER_ACTIVITY = new Date(2026, 7, 20, 15, 45)
const TIME_OPTIONS = { hour: 'numeric', minute: '2-digit' } as const

describe('task link tooltips', () => {
  beforeEach(() => vi.setSystemTime(NOW))
  afterEach(() => vi.useRealTimers())

  it('shows the full ID and time for today’s full and abbreviated conversation mentions', () => {
    const linkTask = () => ({
      href: `/proj/${ID}`,
      title: 'Fix the parser',
      status: 'paced',
      activityAt: ACTIVITY.toISOString(),
    })
    for (const text of [ID, ID.slice(0, 8)]) {
      const html = renderToStaticMarkup(<Markdown text={text} linkTask={linkTask} />)
      expect(html).toContain(`title="${ID} • ${ACTIVITY.toLocaleTimeString([], TIME_OPTIONS)}"`)
      expect(html).toContain(`href="/proj/${ID}"`)
      expect(html).not.toContain(`title="${text}"`)
    }
  })

  it('shows the compact date and time on older task chips in conversation notes', () => {
    const html = renderToStaticMarkup(
      <TaskChip href={`/proj/${ID}`} title="A task" activityAt={OLDER_ACTIVITY.toISOString()} />,
    )
    const date = OLDER_ACTIVITY.toLocaleDateString([], { month: 'numeric', day: 'numeric' })
    const time = OLDER_ACTIVITY.toLocaleTimeString([], TIME_OPTIONS)
    expect(html).toContain(`title="${ID} • ${date}, ${time}"`)
  })

  it('shows the ID alone when the API projection has no timestamp', () => {
    const html = renderToStaticMarkup(
      <Markdown text={ID} linkTask={() => ({
        href: `/proj/${ID}`,
        title: 'Old task',
        status: 'landed',
      })} />,
    )
    expect(html).toContain(`href="/proj/${ID}"`)
    expect(html).toContain(`title="${ID}"`)
  })
})
