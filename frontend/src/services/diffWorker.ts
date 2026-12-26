import { taskDiff } from './taskDiff'

// Receive only the two text snapshots, never the task, agent or session objects.
self.onmessage = ({ data }) => {
  const { seq, comparison } = data
  self.postMessage({ seq, report: taskDiff(comparison) })
}
