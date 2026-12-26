import { uiPreferences } from './uiPreferences'
// A killed Electron process can lose its latest localStorage writes.
// Read the desktop bookmark before mounting the task list. Web stays per origin.
const key = 'neko:last-terminal'
const historyKey = (id: string) => `neko:history:${id}` as const

export async function restoreTerminalPosition() {
  try {
    const saved = await window.desktopAPI?.terminalPosition?.()
    if (saved === undefined) return
    if (!saved) {
      uiPreferences.removeItem(key)
      return
    }
    uiPreferences.setItem(key, saved.task)
    if (saved.call) uiPreferences.setItem(historyKey(saved.task), saved.call)
    else uiPreferences.removeItem(historyKey(saved.task))
  } catch {
    /* Keep the browser's own last position when the desktop is unavailable. */
  }
}
function persist() {
  const task = uiPreferences.getItem(key)
  const position = task ? { task, call: uiPreferences.getItem(historyKey(task)) || '' } : null
  void window.desktopAPI?.terminalPosition?.(position).catch(() => {})
}
export function rememberTerminal(task: string) {
  if ((uiPreferences.getItem(key) || '') === task) return
  if (task) uiPreferences.setItem(key, task)
  else uiPreferences.removeItem(key)
  persist()
}
export function rememberHistory(task: string, call: string) {
  const k = historyKey(task)
  if ((uiPreferences.getItem(k) || '') === call) return
  if (call) uiPreferences.setItem(k, call)
  else uiPreferences.removeItem(k)
  if (uiPreferences.getItem(key) === task) persist()
}
