import path from 'node:path'
import {
  readTaskEntries,
  retainedProjection,
  readTask as readTaskStore,
  writeTask as writeTaskStore,
  mutateTask as mutateTaskStore,
  mutateRecord,
  queueMutation as queueMutationStore,
  discardPendingMutations,
  observeWrites,
} from './store'
import type { Project } from './projects'
import { PROJECTS } from './config'
import { taskSummary } from './tasks'
import { TASK_ID, taskKey } from './task-identity'
import { TaskLinkIndex } from './task-links'
import { conversationIndex } from '../shared/conversationSearch'
import type { Task } from './task-record'

// Bind the generic task store (server/store.ts) to the concrete Task type, so
// the rest of the server keeps the same typed call sites.
const isListable = (id: string, record: Task) =>
  TASK_ID.test(id) && (record.id === undefined || record.id === id)
export const readTasks = async (dataDir: string) =>
  (await readTaskEntries<Task>(dataDir))
    .filter(({ id, record }) => isListable(id, record))
    .map(({ id, record }) => ({ ...record, id }))
export const readListed = retainedProjection((record, id) => {
  const task = record as Task
  if (!isListable(id, task)) return null
  return { summary: taskSummary({ ...task, id }), index: conversationIndex(task) }
})
export const readTask = (dataDir: string, id: string) => readTaskStore<Task>(dataDir, id)
export const writeTask = (file: string, task: Task) => writeTaskStore(file, task)
const taskKeyForFile = (file: string) => {
  const dir = path.dirname(file)
  const project = PROJECTS.find((p) => dir === p.dataDir || dir === p.archiveDir)
  return project ? taskKey(project.slug, path.basename(file, '.json')) : null
}
export const mutateTask = (
  file: string,
  fn: (task: Task) => void,
  afterCommit?: (task: Task) => void,
) => {
  const key = taskKeyForFile(file)
  if (!key) return Promise.reject(new Error(`not a task file in any project: ${file}`))
  return mutateTaskStore(file, fn, {
    key,
    ...(afterCommit ? { afterCommit } : {}),
  })
}

export const queueTaskMutation = (
  file: string,
  fn: (task: Task) => void,
  delayMs: number,
) => {
  const key = taskKeyForFile(file)
  if (!key) throw new Error(`not a task file in any project: ${file}`)
  queueMutationStore(file, fn, { key, delayMs })
}

export const discardPendingTaskMutations = (file: string) => {
  const key = taskKeyForFile(file)
  if (key) discardPendingMutations(key)
}

export async function mutateTaskInPools(
  project: Project,
  id: string,
  fn: (task: Task) => void,
): Promise<Task | null> {
  let isArchived = false
  const updated = await mutateRecord<Task>(
    taskKey(project.slug, id),
    async () => {
      const active = await readTask(project.dataDir, id)
      const archived = await readTask(project.archiveDir, id)
      if (active && archived)
        throw new Error(`task exists in both active and archive pools: ${id}`)
      const record = active ?? archived
      if (!record) return null
      isArchived = !!archived
      return {
        file: path.join(active ? project.dataDir : project.archiveDir, `${id}.json`),
        record,
      }
    },
    fn,
  )
  return updated ? { ...updated, ...(isArchived ? { archived: true } : {}) } : null
}

export const taskLinkIndex = new TaskLinkIndex(PROJECTS)
observeWrites((file, value) => taskLinkIndex.observeWrite(file, value))

// The error for an id that names no task. Naming the id shows a caller what was
// looked up (a stray `--`, a typo), and "in this project" because a task can't
// reach tasks in other projects.
export const noTask = (id: string) => `no task ${id} in this project`

// For a route that reads only the active pool, which would otherwise report an
// archived task as missing.
export async function noSuchTask(project: Project, id: string): Promise<string> {
  return (await readTask(project.archiveDir, id)) ? `task ${id} is archived` : noTask(id)
}
