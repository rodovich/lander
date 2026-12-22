import { useEffect, useMemo } from 'react'
import { usePersistentState } from './hooks'
import type { TaskLink } from './types'
import { READ_DWELL_MS } from './useReadMarker'

export type ProjectActivity = 'wedged' | 'paced'

// How far each project has been viewed, by slug: the end of the latest turn it
// had at the time. Server stamps, so they compare with turn ends directly.
type ViewedThrough = Record<string, string>

const STORAGE_KEY = 'lander:projectsViewedThrough'

// The projects with a turn that ended since they were last viewed, in an open
// task the user follows directly; 'wedged' if any such task is wedged. All of a
// never-viewed project's turns are new.
export function projectActivity(
  links: TaskLink[],
  viewed: ViewedThrough,
): Map<string, ProjectActivity> {
  const activity = new Map<string, ProjectActivity>()
  for (const t of links) {
    if (t.archived || t.managed || t.status === 'landed') continue
    if (!t.lastTurnEndedAt || t.lastTurnEndedAt <= (viewed[t.projectSlug] ?? '')) continue
    if (t.status === 'wedged') activity.set(t.projectSlug, 'wedged')
    else if (!activity.has(t.projectSlug)) activity.set(t.projectSlug, 'paced')
  }
  return activity
}

// The end of the project's latest turn, or '' before its first. Landed tasks
// count, so reopening one doesn't make a turn from before the last view new.
export function latestTurnEnd(links: TaskLink[], project: string): string {
  let latest = ''
  for (const t of links)
    if (t.projectSlug === project && t.lastTurnEndedAt && t.lastTurnEndedAt > latest)
      latest = t.lastTurnEndedAt
  return latest
}

// Each project's activity. The open project's clears once its latest turn has
// been there for the read dwell with the tab active.
export function useProjectActivity(opts: {
  taskLinks: TaskLink[]
  project: string
  tabActive: boolean
}): Map<string, ProjectActivity> {
  const { taskLinks, project, tabActive } = opts
  const [viewed, setViewed] = usePersistentState<ViewedThrough>(STORAGE_KEY, {})

  // Follow the other tabs' views, which also keeps this tab's next write from
  // undoing them.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && e.newValue) setViewed(JSON.parse(e.newValue))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [setViewed])

  const latest = useMemo(() => latestTurnEnd(taskLinks, project), [taskLinks, project])
  const unviewed = latest > (viewed[project] ?? '')
  useEffect(() => {
    if (!unviewed || !tabActive) return
    const timer = setTimeout(
      () => setViewed((prev) => ({ ...prev, [project]: latest })),
      READ_DWELL_MS,
    )
    return () => clearTimeout(timer)
  }, [project, latest, unviewed, tabActive, setViewed])

  return useMemo(() => projectActivity(taskLinks, viewed), [taskLinks, viewed])
}
