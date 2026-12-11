import { describe, expect, it } from 'vitest'
import { availableTaskActions } from './taskActions'
import type { TaskWithProject } from './types'

const AT = '2026-06-26T10:00:00.000Z'
const LATER = '2026-06-26T11:00:00.000Z'

const task = (over: Partial<TaskWithProject> = {}): TaskWithProject => ({
  id: 'task1',
  agent: 'claude',
  title: 'Fix the parser',
  status: 'paced',
  createdAt: AT,
  projectSlug: 'proj',
  items: [],
  rides: [],
  ...over,
})

const actions = (over: Partial<TaskWithProject> = {}) =>
  availableTaskActions(task(over)).map((o) => o.action)

describe('availableTaskActions', () => {
  it('offers every action a paced task can take', () => {
    expect(actions()).toEqual(['land', 'wedge', 'star', 'markUnread', 'archive', 'copyId'])
  })

  it('offers Unstar in place of Star once a task is starred', () => {
    expect(actions({ starred: true })).toContain('unstar')
    expect(actions({ starred: true })).not.toContain('star')
  })

  it('never offers the status a task already holds', () => {
    expect(actions({ status: 'wedged' })).not.toContain('wedge')
    expect(actions({ status: 'landed' })).not.toContain('land')
  })

  it('offers Un-wedge and Un-land only to a task holding that status', () => {
    expect(actions({ status: 'wedged' })).toContain('unwedge')
    expect(actions({ status: 'wedged' })).not.toContain('unland')
    expect(actions({ status: 'landed' })).toContain('unland')
    expect(actions({ status: 'landed' })).not.toContain('unwedge')
    for (const status of ['paced', 'riding'] as const) {
      expect(actions({ status })).not.toContain('unwedge')
      expect(actions({ status })).not.toContain('unland')
    }
  })

  // A riding task has a live run the server won't archive.
  it('withholds Archive from a riding task', () => {
    expect(actions({ status: 'riding' })).not.toContain('archive')
    expect(actions({ status: 'paced' })).toContain('archive')
  })

  it('offers Launch only to a task with a scheduled start to bring forward', () => {
    expect(actions({ scheduledFor: LATER })).toContain('launch')
    expect(actions()).not.toContain('launch')
  })

  it('withholds Mark unread from a task already showing unviewed updates', () => {
    const items = [{ id: 'e1', at: LATER, kind: 'event', eventKind: 'notified' }] as TaskWithProject['items']
    expect(actions({ readThrough: AT, items })).not.toContain('markUnread')
    expect(actions({ readThrough: LATER, items })).toContain('markUnread')
  })

  it('collapses an archived task to a single Restore', () => {
    expect(availableTaskActions(task({ archived: true, status: 'landed' }))).toEqual([
      { action: 'restore', label: 'Restore', group: 'status' },
    ])
  })

  // A managed task moves only with the task managing it.
  it('withholds Archive and Restore from a managed task', () => {
    expect(actions({ managed: true, spawnedBy: 'parent' })).not.toContain('archive')
    expect(actions({ managed: true, spawnedBy: 'parent', archived: true })).toEqual([])
  })

  // The menu rules a line wherever the group changes, so each group's actions
  // must be contiguous or it would draw extra lines.
  it('keeps each group contiguous: status, then other, then clipboard', () => {
    const groups = (over: Partial<TaskWithProject>) =>
      availableTaskActions(task(over)).map((o) => `${o.action}:${o.group}`)
    expect(groups({ status: 'wedged', scheduledFor: LATER })).toEqual([
      'launch:status',
      'land:status',
      'unwedge:status',
      'star:other',
      'markUnread:other',
      'archive:other',
      'copyId:clipboard',
    ])
    expect(groups({ status: 'riding' })).toEqual([
      'land:status',
      'pace:status',
      'wedge:status',
      'star:other',
      'markUnread:other',
      'copyId:clipboard',
    ])
  })
})
