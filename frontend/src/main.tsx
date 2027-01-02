import React from 'react'
import ReactDOM from 'react-dom/client'
import { App, type InboxShell, loadInbox } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ensureValue } from './viewValues'
import './styles.css'

import { relayApi, sendJson } from './services/api'
import { applyAppearance, readAppearance } from './services/appearance'
import { connectHistory, scheduleHistoryMigration } from './services/localHistory'
import { uiPreferences } from './services/uiPreferences'
import { installOverscroll } from './shared/overscroll'

if (window.desktopAPI?.platform) document.documentElement.dataset.platform = window.desktopAPI.platform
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
  await uiPreferences.preload(sendJson, window.desktopAPI?.terminalPosition)
  return true
}
function AppRoot({ migrate, inbox }: { migrate: boolean; inbox?: InboxShell }) {
  React.useEffect(() => installOverscroll(document), [])
  React.useEffect(() => {
    if (migrate) return scheduleHistoryMigration(uiPreferences.historyMigrated())
  }, [migrate])
  return <App initialInbox={inbox} />
}
// React.lazy suspends on its first call even for a cached module. Resolve the
// desktop inbox alongside preferences and keep the lazy path for a failed load.
const inbox = window.desktopAPI?.isDesktop
  ? loadInbox().then(
      (m) => m.default,
      () => undefined
    )
  : undefined
void Promise.all([loadPreferences().catch(() => false), inbox]).then(([migrate, shell]) => {
  applyAppearance(readAppearance())
  ReactDOM.createRoot(ensureValue(document.getElementById('root'), 'document.getElementById(')).render(
    <React.StrictMode>
      <ErrorBoundary root>
        <AppRoot migrate={migrate} inbox={shell} />
      </ErrorBoundary>
    </React.StrictMode>
  )
})
