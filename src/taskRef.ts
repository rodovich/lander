import type { TaskLink } from './types'

export type TaskRef = { projectSlug: string; id: string }

export function taskKey(projectSlug: string, id: string): string {
  return `${projectSlug}/${id}`
}

export function taskKeyOf(task: TaskRef): string {
  return taskKey(task.projectSlug, task.id)
}

export function taskRefFromPath(pathname = window.location.pathname): TaskRef | null {
  const parts = pathname.split('/').filter(Boolean)
  return parts.length === 2 ? { projectSlug: parts[0], id: parts[1] } : null
}

export function taskRefFromQuery(search: string): TaskRef | null {
  const params = new URLSearchParams(search)
  const projectSlug = params.get('project')
  const id = params.get('task')
  return projectSlug && id ? { projectSlug, id } : null
}

export function taskHref(projectSlug: string, id: string): string {
  return `/${projectSlug}/${id}`
}

// A bare task reference, standing alone rather than embedded in a longer
// identifier. Two id formats have existed, and both appear
// in stored history:
//   - the 36-char uuid legacy tasks are still keyed by, which the server
//     minted (and handed claude as its --session-id) before bee1aab;
//   - the 10-char token drawn from the `[A-Za-z0-9_-]` alphabet minted since,
//     which is what `newTaskId` has always produced.
// The 8..10 bound therefore covers a whole current id plus the two legacy
// *short* forms that old messages abbreviate one to: the first 8 hex chars of
// a uuid, and the 8- or 9-char prefix of a current id that the task prompt
// once told agents to print. The CLI no longer accepts either — this is
// display-only, so those older conversations keep linking. 8 is the floor
// because it is long enough that an ordinary word rarely collides.
export const TASK_ID =
  /(?<![0-9A-Za-z_-])(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-Za-z_-]{8,10})(?![0-9A-Za-z_-])/gi

export function migrateLegacyTaskValues<T>(
  values: Record<string, T>,
  links: TaskLink[],
): Record<string, T> {
  const uniqueProject = new Map<string, string | null>()
  for (const link of links) {
    const prior = uniqueProject.get(link.id)
    uniqueProject.set(
      link.id,
      prior === undefined
        ? link.projectSlug
        : prior === link.projectSlug
          ? prior
          : null,
    )
  }
  let next = values
  for (const [legacyId, value] of Object.entries(values)) {
    if (legacyId.includes('/')) continue
    const projectSlug = uniqueProject.get(legacyId)
    if (!projectSlug) continue
    if (next === values) next = { ...values }
    const qualified = taskKey(projectSlug, legacyId)
    if (next[qualified] === undefined) next[qualified] = value
    delete next[legacyId]
  }
  return next
}
