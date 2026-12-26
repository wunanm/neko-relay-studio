import { ensureValue } from './viewValues'
import React from 'react'
import { ErrorBoundary } from './components/ErrorBoundary'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import './styles.css'

import { restoreTerminalPosition } from './services/terminalPosition'

import { connectHistory } from './services/localHistory'
import { uiPreferences } from './services/uiPreferences'
import { fetchJson } from './services/api'
const base = import.meta.env.VITE_API_BASE
const local = !base || new URL(base, window.location.href).origin === window.location.origin
if (local) connectHistory(fetchJson)
void (local ? uiPreferences.preload(fetchJson) : Promise.resolve())
  .then(restoreTerminalPosition)
  .catch(() => undefined)
  .then(() => {
    ReactDOM.createRoot(ensureValue(document.getElementById('root'), 'document.getElementById(')).render(
      <React.StrictMode>
        <ErrorBoundary root>
          <App />
        </ErrorBoundary>
      </React.StrictMode>
    )
  })
