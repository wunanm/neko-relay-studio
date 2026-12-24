import { useSyncExternalStore } from 'react';
import type { TerminalLogEntry as Log } from '../types/relay';

const rows = new Map<string, Log[]>(),
  empty: Log[] = [];
const revision = new Map<string, number>();
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
let frame = 0;
function publish(id: string, items: Log[]) {
  rows.set(id, items.slice(-400));
  if (!frame)
    frame = requestAnimationFrame(() => {
      frame = 0;
      listeners.forEach((fn) => fn());
    });
}
export function appendLog(entry: Log) {
  const list = rows.get(entry.taskId) || empty;
  if (!list.some((l) => l.id === entry.id)) publish(entry.taskId, [...list, entry]);
}
export function historyFor(id: string) {
  const before = revision.get(id);
  return (items: Log[]) => {
    if (before !== revision.get(id)) return;
    const merged = new Map([...items, ...(rows.get(id) || empty)].map((l) => [l.id, l]));
    publish(
      id,
      [...merged.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    );
  };
}
export function clearLogs(id: string) {
  revision.set(id, (revision.get(id) || 0) + 1);
  publish(id, []);
}
export function useLogs(id: string) {
  return useSyncExternalStore(subscribe, () => rows.get(id) || empty);
}
