import { historyKey, terminalKey as key, uiPreferences } from './uiPreferences'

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
