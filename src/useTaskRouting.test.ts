import { describe, expect, it } from 'vitest'
import { taskKeyOf, type TaskRef } from './taskRef'
import { resolveTaskSelection } from './useTaskRouting'

const task = (id: string, projectSlug = 'lander'): TaskRef => ({ id, projectSlug })

describe('resolveTaskSelection', () => {
  it.each([
    ['initial load at /', null],
    ['switching projects or archiving the open task', taskKeyOf(task('old', 'other'))],
  ])('pins the fallback after %s so a later reorder stays on the open task', (_label, priorKey) => {
    const a = task('a')
    const b = task('b')
    const keyA = taskKeyOf(a)

    const initial = resolveTaskSelection({
      selectedTaskKey: priorKey,
      pendingRouteKey: null,
      loading: false,
      tasks: [a, b],
      orderedTasks: [a, b],
    })
    expect(initial).toEqual({ selected: keyA, pin: keyA })

    const afterReorder = resolveTaskSelection({
      selectedTaskKey: initial.pin,
      pendingRouteKey: null,
      loading: false,
      tasks: [a, b],
      orderedTasks: [b, a],
    })
    expect(afterReorder).toEqual({ selected: keyA, pin: null })
  })

  it('does not pin while loading or while a route is pending', () => {
    const a = task('a')
    const keyA = taskKeyOf(a)
    const keyTarget = taskKeyOf(task('target', 'other'))

    expect(
      resolveTaskSelection({
        selectedTaskKey: null,
        pendingRouteKey: null,
        loading: true,
        tasks: [a],
        orderedTasks: [a],
      }),
    ).toEqual({ selected: keyA, pin: null })

    expect(
      resolveTaskSelection({
        selectedTaskKey: keyTarget,
        pendingRouteKey: keyTarget,
        loading: false,
        tasks: [a],
        orderedTasks: [a],
      }),
    ).toEqual({ selected: keyTarget, pin: null })
  })

  it('returns null when the list is empty', () => {
    expect(
      resolveTaskSelection({
        selectedTaskKey: null,
        pendingRouteKey: null,
        loading: false,
        tasks: [],
        orderedTasks: [],
      }),
    ).toEqual({ selected: null, pin: null })
  })
})
