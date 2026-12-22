import { memo } from 'react'
import { lastPathComponent } from './format'
import type { FlowTelemetry } from './api'
import { SegmentedControl } from './segmentedControl'
import { UsageButton } from './telemetry'
import type { Project } from './types'
import type { ProjectActivity } from './useProjectActivity'

// The panels the navbar's buttons open in the detail pane, in place of a task.
export type Panel = 'stats' | 'watchers'

const PANEL_LABELS: Record<Panel, string> = { stats: 'Stats', watchers: 'Watchers' }

// The bar across the top of the page: the brand, the project switcher, the
// app-wide error if there is one, the flows' usage, the project's stats, and the
// watcher settings.
export const Navbar = memo(function Navbar({
  projects,
  project,
  setProject,
  activity,
  markProjectViewed,
  panel,
  onTogglePanel,
  error,
  telemetry,
}: {
  projects: Project[]
  project: string
  setProject: (slug: string) => void
  activity: Map<string, ProjectActivity>
  markProjectViewed: (slug: string) => void
  panel: Panel | null
  onTogglePanel: (panel: Panel) => void
  error: string | null
  telemetry: FlowTelemetry
}) {
  return (
    <nav className="navbar">
      <div className="navbar-start">
        <img className="navbar-brand" src="/wordmark.svg" alt="lander" height={20} />
        {projects.length > 0 && (
          <SegmentedControl
            label="Project"
            value={project}
            onChange={setProject}
            onDoubleClick={markProjectViewed}
            options={projects.map((p) => {
              const status = activity.get(p.slug)
              return {
                value: p.slug,
                label: (
                  <>
                    {lastPathComponent(p.path)}
                    {status && (
                      <span
                        className={`unseen-dot corner ${status}`}
                        role="img"
                        aria-label={
                          status === 'wedged' ? 'New activity in a wedged task' : 'New activity'
                        }
                      />
                    )}
                  </>
                ),
                title: p.path,
              }
            })}
          />
        )}
        {error && (
          <div className="navbar-error" role="alert" title={error}>
            {error}
          </div>
        )}
      </div>
      <div className="navbar-actions">
        <UsageButton telemetry={telemetry} />
        {project &&
          (['stats', 'watchers'] as const).map((name) => (
            <button
              key={name}
              type="button"
              className={'action-button' + (panel === name ? ' active' : '')}
              aria-pressed={panel === name}
              onClick={() => onTogglePanel(name)}
            >
              {PANEL_LABELS[name]}
            </button>
          ))}
      </div>
    </nav>
  )
})
