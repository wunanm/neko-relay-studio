import { ensureValue } from './viewValues'
import React from 'react'
import { ErrorBoundary } from './components/ErrorBoundary'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import './styles.css'

import { restoreTerminalPosition } from './services/terminalPosition'

import { connectHistory, scheduleHistoryMigration } from './services/localHistory'
import { uiPreferences } from './services/uiPreferences'
import { relayApi, sendJson } from './services/api'
const base = import.meta.env.VITE_API_BASE
const local = !base || new URL(base, window.location.href).origin === window.location.origin
// A worker is also served from the same origin. It must never be asked for
// client preferences, nor receive a browser's legacy history on first load.
async function loadPreferences() {
  if (!local) return false
  if (!window.desktopAPI?.isDesktop) {
    const health = await relayApi.checkHealth()
    if (!health?.ok || health.worker) return false
  }
  connectHistory(sendJson)
  await uiPreferences.preload(sendJson)
  await restoreTerminalPosition()
  return true
}
function AppRoot({ migrate }: { migrate: boolean }) {
  React.useEffect(() => {
    if (migrate) return scheduleHistoryMigration(uiPreferences.historyMigrated())
  }, [migrate])
  return <App />
}
void loadPreferences()
  .catch(() => false)
  .then((migrate) => {
    ReactDOM.createRoot(ensureValue(document.getElementById('root'), 'document.getElementById(')).render(
      <React.StrictMode>
        <ErrorBoundary root>
          <AppRoot migrate={migrate} />
        </ErrorBoundary>
      </React.StrictMode>
    )
  })
