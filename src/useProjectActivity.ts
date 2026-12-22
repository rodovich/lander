import { useCallback, useEffect, useMemo } from 'react'
import { usePersistentState } from './hooks'
import type { TaskLink } from './types'
import { READ_DWELL_MS } from './useReadMarker'

export type ProjectActivity = 'wedged' | 'paced'

// How far each project has been viewed, by slug: its latest news at the time.
// Server stamps, so they compare with a task's `newsAt` directly.
type ViewedThrough = Record<string, string>

const STORAGE_KEY = 'lander:projectsViewedThrough'

// The projects with news since they were last viewed, or any at all if they never
// were, in an open task the user follows directly; 'wedged' if any task with
// such news is wedged.
export function projectActivity(
  links: TaskLink[],
  viewed: ViewedThrough,
): Map<string, ProjectActivity> {
  const activity = new Map<string, ProjectActivity>()
  for (const t of links) {
    if (t.archived || t.managed || t.status === 'landed') continue
    if (!t.newsAt || t.newsAt <= (viewed[t.projectSlug] ?? '')) continue
    if (t.status === 'wedged') activity.set(t.projectSlug, 'wedged')
    else if (!activity.has(t.projectSlug)) activity.set(t.projectSlug, 'paced')
  }
  return activity
}

// The time of the project's latest news, or '' if it has none. Landed tasks
// count, so reopening one doesn't make a turn from before the last view new.
export function latestNews(links: TaskLink[], project: string): string {
  let latest = ''
  for (const t of links)
    if (t.projectSlug === project && t.newsAt && t.newsAt > latest) latest = t.newsAt
  return latest
}

// Each project's activity. The open project's clears once its latest news has
// been there for the read dwell with the tab active; markProjectViewed clears
// any project's at once.
export function useProjectActivity(opts: {
  taskLinks: TaskLink[]
  project: string
  tabActive: boolean
}): {
  activity: Map<string, ProjectActivity>
  markProjectViewed: (slug: string) => void
} {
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

  const latest = useMemo(() => latestNews(taskLinks, project), [taskLinks, project])
  const unviewed = latest > (viewed[project] ?? '')
  useEffect(() => {
    if (!unviewed || !tabActive) return
    const timer = setTimeout(
      () => setViewed((prev) => ({ ...prev, [project]: latest })),
      READ_DWELL_MS,
    )
    return () => clearTimeout(timer)
  }, [project, latest, unviewed, tabActive, setViewed])

  const activity = useMemo(() => projectActivity(taskLinks, viewed), [taskLinks, viewed])
  const markProjectViewed = useCallback(
    (slug: string) =>
      setViewed((prev) => ({ ...prev, [slug]: latestNews(taskLinks, slug) })),
    [taskLinks, setViewed],
  )
  return { activity, markProjectViewed }
}
