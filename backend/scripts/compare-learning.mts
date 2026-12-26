// node scripts/compare-learning.mjs [path to a read-only copy of orchestration.sqlite]
import { DatabaseSync } from 'node:sqlite'
import { compareWindow } from '../src/orchestration/learningComparison.mjs'

const source = process.argv[2]
function read(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare(`SELECT owner,rows FROM core_neural_examples ORDER BY owner,at,task_id`).all()
    return [...Map.groupBy(rows, (r) => r.owner).values()].map((list) =>
      list.slice(-128).map((r) => JSON.parse(String(r.rows)))
    )
  } finally {
    db.close()
  }
}
const synthetic = (count: number) =>
  Array.from({ length: count }, (_, i) => [
    {
      goal: `task-${i}`,
      features: ['developer', 'ui', 'feature', 'medium', i >= count - 3 ? 'new' : i % 2 ? 'script' : 'web'],
      target: i % 13 === 0 ? 1 - (i % 2) : i % 2,
    },
  ])
const groups = source ? read(source) : [32, 64, 128].map(synthetic)
console.log(source ? '只读本机样本 · 按配置分别报告，不输出成员身份' : '合成样本演示，不代表真实成员表现')
for (const tasks of groups) {
  const { results, ...info } = compareWindow(tasks, Math.max(8, Math.floor(tasks.length / 5)))
  console.log(info)
  console.table(
    results.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, typeof v === 'number' ? Number(v.toFixed(5)) : v])
      )
    )
  )
}
