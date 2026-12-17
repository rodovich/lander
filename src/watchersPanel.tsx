import { useCallback, useEffect, useState } from 'react'
import { loadWatchers, setWatcherEnabled } from './api'
import { PanelHeader } from './panelHeader'
import type { Watcher } from './types'

// The bundled watchers, which are the user's rather than the project's: a
// watcher runs with the same credentials whichever project's task arms it.
export function WatchersPanel({ onClose }: { onClose: () => void }) {
  const [watchers, setWatchers] = useState<Watcher[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    try {
      setWatchers(await loadWatchers())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const setEnabled = async (watcher: Watcher, enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await setWatcherEnabled(watcher.name, enabled)
      await reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PanelHeader title="Watchers" onClose={onClose} />
      <div className="watchers-panel">
        {error && <div className="error">{error}</div>}
        <p className="watchers-note">
          A task can wait on one of these with <code>lander ride --watch</code> only
          while it is enabled. These settings apply to every project.
        </p>
        {watchers ? (
          <ul className="watcher-setting-list">
            {watchers.map((watcher) => (
              <li key={watcher.name}>
                <label className="watcher-setting">
                  <input
                    type="checkbox"
                    checked={watcher.enabled}
                    disabled={busy}
                    onChange={(e) => void setEnabled(watcher, e.target.checked)}
                  />
                  <span className="watcher-name">{watcher.name}</span>
                  <span className="watcher-setting-description">
                    {watcher.description}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          !error && <div className="spinner" aria-hidden />
        )}
      </div>
    </>
  )
}
