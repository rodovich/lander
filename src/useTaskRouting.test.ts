import { describe, expect, it } from 'vitest'
import { taskKeyOf, type TaskRef } from './taskRef'
import { nextSelectedTaskKey } from './useTaskRouting'

const task = (id: string, projectSlug = 'lander'): TaskRef => ({ id, projectSlug })

describe('nextSelectedTaskKey', () => {
  it.each([
    ['initial load at /', null],
    ['switching projects or archiving the open task', taskKeyOf(task('old', 'other'))],
  ])('selects the first task after %s and keeps it across later reorders', (_label, priorKey) => {
    const a = task('a')
    const b = task('b')
    const keyA = taskKeyOf(a)

    const selected = nextSelectedTaskKey({
      selectedTaskKey: priorKey,
      pendingRouteKey: null,
      loading: false,
      tasks: [a, b],
      orderedTasks: [a, b],
    })
    expect(selected).toBe(keyA)

    const afterReorder = nextSelectedTaskKey({
      selectedTaskKey: selected,
      pendingRouteKey: null,
      loading: false,
      tasks: [a, b],
      orderedTasks: [b, a],
    })
    expect(afterReorder).toBe(keyA)
  })

  it('leaves selection unchanged while loading or while a route is pending', () => {
    const a = task('a')
    const keyTarget = taskKeyOf(task('target', 'other'))

    expect(
      nextSelectedTaskKey({
        selectedTaskKey: keyTarget,
        pendingRouteKey: null,
        loading: true,
        tasks: [],
        orderedTasks: [],
      }),
    ).toBe(keyTarget)

    expect(
      nextSelectedTaskKey({
        selectedTaskKey: keyTarget,
        pendingRouteKey: keyTarget,
        loading: false,
        tasks: [a],
        orderedTasks: [a],
      }),
    ).toBe(keyTarget)
  })

  it('clears a stale selection when the loaded list is empty', () => {
    expect(
      nextSelectedTaskKey({
        selectedTaskKey: taskKeyOf(task('old', 'other')),
        pendingRouteKey: null,
        loading: false,
        tasks: [],
        orderedTasks: [],
      }),
    ).toBeNull()
  })
})
