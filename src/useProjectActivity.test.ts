import { describe, expect, it } from 'vitest'
import type { TaskLink } from './types'
import { latestNews, projectActivity } from './useProjectActivity'

const T = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString()

const link = (over: Partial<TaskLink>): TaskLink => ({
  id: 't',
  projectSlug: 'one',
  title: 'Task',
  status: 'paced',
  archived: false,
  newsAt: T(5),
  ...over,
})

describe('projectActivity', () => {
  const statuses = (links: TaskLink[], viewed = {}) =>
    Object.fromEntries(projectActivity(links, viewed))

  it('marks only projects with news from after they were viewed', () => {
    const links = [link({}), link({ projectSlug: 'two' }), link({ projectSlug: 'three' })]
    expect(statuses(links, { one: T(4), two: T(5) })).toEqual({ one: 'paced', three: 'paced' })
  })

  it('ignores landed, archived, and managed tasks, and tasks with no news', () => {
    expect(
      statuses([
        link({ status: 'landed' }),
        link({ archived: true }),
        link({ managed: true, status: 'wedged' }),
        link({ status: 'riding', newsAt: undefined }),
      ]),
    ).toEqual({})
  })

  it('is wedged when any news is a wedged task’s, in either order', () => {
    const wedged = link({ status: 'wedged' })
    expect(statuses([wedged, link({})])).toEqual({ one: 'wedged' })
    expect(statuses([link({}), wedged])).toEqual({ one: 'wedged' })
  })

  it('stays paced when the wedged task’s news was already viewed', () => {
    const links = [link({ status: 'wedged' }), link({ newsAt: T(9) })]
    expect(statuses(links, { one: T(5) })).toEqual({ one: 'paced' })
  })
})

describe('latestNews', () => {
  it('takes the project’s latest, landed tasks included', () => {
    const links = [
      link({}),
      link({ status: 'landed', newsAt: T(7) }),
      link({ projectSlug: 'two', newsAt: T(9) }),
    ]
    expect(latestNews(links, 'one')).toBe(T(7))
    expect(latestNews(links, 'three')).toBe('')
  })
})
