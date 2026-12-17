import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './errorBoundary'
import { markStarted } from './startupRecovery'
import './styles.css'

markStarted()

if (import.meta.env.DEV) {
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload()
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary label="lander">
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
