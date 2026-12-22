import { describe, expect, it } from 'vitest'
import type { TaskLink } from './types'
import { latestTurnEnd, projectActivity } from './useProjectActivity'

const T = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString()

const link = (over: Partial<TaskLink>): TaskLink => ({
  id: 't',
  projectSlug: 'one',
  title: 'Task',
  status: 'paced',
  archived: false,
  lastTurnEndedAt: T(5),
  ...over,
})

describe('projectActivity', () => {
  const statuses = (links: TaskLink[], viewed = {}) =>
    Object.fromEntries(projectActivity(links, viewed))

  it('marks only projects with a turn that ended after they were viewed', () => {
    const links = [link({}), link({ projectSlug: 'two' }), link({ projectSlug: 'three' })]
    expect(statuses(links, { one: T(4), two: T(5) })).toEqual({ one: 'paced', three: 'paced' })
  })

  it('ignores landed, archived, and managed tasks, and tasks with no ended turn', () => {
    expect(
      statuses([
        link({ status: 'landed' }),
        link({ archived: true }),
        link({ managed: true, status: 'wedged' }),
        link({ status: 'riding', lastTurnEndedAt: undefined }),
      ]),
    ).toEqual({})
  })

  it('is wedged when any new turn is a wedged task’s, in either order', () => {
    const wedged = link({ status: 'wedged' })
    expect(statuses([wedged, link({})])).toEqual({ one: 'wedged' })
    expect(statuses([link({}), wedged])).toEqual({ one: 'wedged' })
  })

  it('stays paced when the wedged task’s turn was already viewed', () => {
    const links = [link({ status: 'wedged' }), link({ lastTurnEndedAt: T(9) })]
    expect(statuses(links, { one: T(5) })).toEqual({ one: 'paced' })
  })
})

describe('latestTurnEnd', () => {
  it('takes the project’s latest turn, landed tasks included', () => {
    const links = [
      link({}),
      link({ status: 'landed', lastTurnEndedAt: T(7) }),
      link({ projectSlug: 'two', lastTurnEndedAt: T(9) }),
    ]
    expect(latestTurnEnd(links, 'one')).toBe(T(7))
    expect(latestTurnEnd(links, 'three')).toBe('')
  })
})
