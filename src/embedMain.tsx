import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { EmbedPreview, EmbedTask } from './embed'
import { isFramed, tellWidget } from './embedFrame'
import { ErrorBoundary } from './errorBoundary'
import { markStarted } from './startupRecovery'
import { taskRefFromQuery } from './taskRef'
import { PREVIEW_PARAM } from '../widget/messages'
import './styles.css'

markStarted()

const taskRef = taskRefFromQuery(window.location.search)
const preview = new URLSearchParams(window.location.search).has(PREVIEW_PARAM)
// The app's page shows through around the preview.
if (preview) {
  document.body.classList.add('embed-preview-page')
  if (isFramed()) {
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') tellWidget({ type: 'lander-preview-closed' })
    })
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary label="lander">
      {!taskRef ? (
        <div className="placeholder">No task named</div>
      ) : preview ? (
        <EmbedPreview projectSlug={taskRef.projectSlug} />
      ) : (
        <EmbedTask taskRef={taskRef} />
      )}
    </ErrorBoundary>
  </StrictMode>,
)
