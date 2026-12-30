import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

// Existing modules may shrink. Every new business module gets 500 lines.
const existing: Record<string, number> = {
  'frontend/src/channels/AppShell.tsx': 816,
  'frontend/src/components/AdaptivePanel.tsx': 578,
  'frontend/src/components/CoreWorkbench.tsx': 754,
  'frontend/src/components/DiffPane.tsx': 797,
  'frontend/src/components/LiveBoard.tsx': 628,
  'frontend/src/components/MemberCenter.tsx': 733,
  'frontend/src/components/ModelPicker.tsx': 508,
  'frontend/src/components/NekoIcons.tsx': 681,
  'frontend/src/components/NekoRail.tsx': 614,
  'frontend/src/components/NewCommandModal.tsx': 601,
  'frontend/src/components/PreviewPane.tsx': 768,
  'backend/src/ecosystem.mts': 537,
  'backend/src/mcpManager.mts': 549,
  'backend/src/server.mts': 568,
  'backend/src/orchestration/apiStore.mts': 566,
  'backend/src/orchestration/experience.mts': 521,
  'backend/src/orchestration/planner.mts': 673,
  'backend/src/orchestration/projectToolchains.mts': 650,
  'backend/src/orchestration/replan.mts': 756,
  'backend/src/orchestration/room.mts': 526,
  'backend/src/orchestration/runProject.mts': 516,
  'backend/src/orchestration/scheduler.mts': 739,
  'backend/src/orchestration/taskDefinition.mts': 617,
  'backend/src/orchestration/taskOperations.mts': 606,
  'backend/src/orchestration/engine/repairFlow.mts': 544,
  'backend/src/orchestration/engine/reservation.mts': 550,
  'backend/src/orchestration/engine/turnExecutor.mts': 658,
  'backend/src/orchestration/drivers/antigravity/cli.mts': 561,
  'packages/protocol/rpc.mts': 715,
  'packages/protocol/tasks.mts': 720,
}

export function moduleLimit(file: string) {
  return existing[file] ?? 500
}
export async function sourceBudgets(root: string) {
  const over: string[] = []
  const measured: Record<string, number> = {}
  async function visit(dir: string) {
    const list = await readdir(path.join(root, dir), { withFileTypes: true })
    for (const entry of list) {
      const file = `${dir}/${entry.name}`
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      if (entry.isDirectory() && dir !== 'desktop') {
        await visit(file)
        continue
      }
      if (!/\.(?:[cm]?ts|tsx)$/.test(file) || /(?:\.test\.|\.d\.|Test\.|Fixture\.)/.test(file)) continue
      if (!entry.isFile()) throw Error(`业务源码路径不是普通文件 ${file}`)
      const text = await readFile(path.join(root, file), 'utf8')
      const lines = text.trimEnd().split(/\r?\n/).length
      measured[file] = lines
      const cap = moduleLimit(file)
      if (lines > cap) over.push(`${file} ${lines} > ${cap}`)
    }
  }
  for (const dir of ['frontend/src', 'backend/src', 'desktop', 'packages/protocol']) await visit(dir)
  if (Object.keys(measured).length === 0) throw Error('未找到业务源码')
  return { measured, over }
}
