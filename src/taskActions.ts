import { isUnread } from './readMarker'
import type { TaskWithProject } from './types'

export type TaskAction =
  | 'launch'
  | 'wedge'
  | 'unwedge'
  | 'pace'
  | 'land'
  | 'unland'
  | 'star'
  | 'unstar'
  | 'copyId'
  | 'markRead'
  | 'markUnread'
  | 'archive'
  | 'restore'

// One action a task offers. `group` says what kind of thing it does — move the
// task between statuses, copy something about it to the clipboard, or act on it
// some other way — so a menu can set the kinds apart without knowing which
// action is which.
export type TaskActionOption = {
  action: TaskAction
  label: string
  group: 'status' | 'other' | 'clipboard'
}

// What a task offers right now: only the actions that would be both *visible
// and enabled* for its current status, so e.g. a landed task offers Un-land but
// not Land, and an archived one collapses to a single
// Restore, or to nothing when a task manages it. The rules, action by action:
//
//  - launch:     a scheduled task (scheduledFor set, paced or wedged), to run it early
//  - land:       any task not already landed
//  - unland:     a landed task, to clear the land without waking it
//  - pace:       a riding task, to interrupt its turn and leave it paced
//  - wedge:      any task not already wedged
//  - unwedge:    a wedged task, to clear the wedge without waking it
//  - star:       any task not already starred
//  - unstar:     a starred task
//  - markUnread: any task that isn't already showing unviewed updates
//  - archive:    see canArchive
//  - copyId:     any task, to copy its id to the clipboard
//  - restore:    an archived task that no task manages
//
// In menu order: the status actions, then the others, then the clipboard ones.
export function availableTaskActions(task: TaskWithProject): TaskActionOption[] {
  if (task.archived)
    return task.managed ? [] : [{ action: 'restore', label: 'Restore', group: 'status' }]
  const options: TaskActionOption[] = []
  const add = (group: TaskActionOption['group']) => (action: TaskAction, label: string) =>
    options.push({ action, label, group })
  const status = add('status')
  const other = add('other')
  const clipboard = add('clipboard')
  if (task.scheduledFor) status('launch', 'Launch')
  if (task.status !== 'landed') status('land', 'Land')
  if (task.status === 'landed') status('unland', 'Un-land')
  if (task.status === 'riding') status('pace', 'Pace')
  if (task.status !== 'wedged') status('wedge', 'Wedge')
  if (task.status === 'wedged') status('unwedge', 'Un-wedge')
  if (task.starred) other('unstar', 'Unstar')
  else other('star', 'Star')
  if (!isUnread(task)) other('markUnread', 'Mark unread')
  if (canArchive(task)) other('archive', 'Archive')
  clipboard('copyId', 'Copy ID')
  return options
}

// Whether to offer archiving an active task: not a riding one, which has a live
// run, and not a managed one, which moves only along with the task managing it.
export function canArchive(task: TaskWithProject): boolean {
  return task.status !== 'riding' && !task.managed
}
