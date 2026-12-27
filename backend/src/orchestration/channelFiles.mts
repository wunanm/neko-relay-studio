import type { JobRecord } from '../contracts.mjs'
import { readWorkspaceText, validateWorkspaceFile } from '../handoffBuilder.mts'
import { listWorkspaceTree } from '../localExplorer.mts'

import { protectedFile } from '../runtimeSafety.mts'
import { checkName, exclusion } from './workspace/policy.mts'

function ordinaryName(name: string) {
  try {
    checkName(name)
    return name.length > 0 && !exclusion(name, true, [])
  } catch {
    return false
  }
}

export const channelFileAllowed = (relative: string) =>
  typeof relative === 'string' &&
  relative.length > 0 &&
  relative.length <= 512 &&
  relative.split('/').every(ordinaryName) &&
  !protectedFile(relative) &&
  !(
    /(^|\/)\.|[\\:]|secret|credential|id_rsa|\.env|[.](pem|key|pfx|p12|kdbx)$/i.test(relative) ||
    Array.from(relative).some((character) => character.charCodeAt(0) < 32)
  )

function reject(): never {
  throw Object.assign(Error('仅能查看本会话已关联工程中的普通文本文件。'), { status: 403 })
}
export async function channelFiles(
  channel: { preferences?: { project?: { id: string } }; tasks: { id: string }[] },
  input: { binding?: unknown; taskId: string; path: string },
  read: (id: string) => JobRecord,
  options: Parameters<typeof validateWorkspaceFile>[2],
  bound: string | undefined = undefined
) {
  let root: string
  if (input?.binding) {
    if (!bound || input.binding !== channel.preferences?.project?.id || input.taskId) reject()
    root = bound
  } else {
    if (!channel.tasks.some((task) => task.id === input?.taskId)) reject()
    const task = read(input.taskId)
    if (!task.orchestration.project) reject()
    root = task.workspacePath
  }
  if (input.path !== undefined) {
    if (!channelFileAllowed(input.path)) reject()
    const { content } = await readWorkspaceText(root, input.path, options)
    return { content }
  }
  await validateWorkspaceFile(root, 'neko-tree-probe', options)
  const { tree, truncated } = await listWorkspaceTree(root)
  const files: string[] = []
  function collect(nodes: typeof tree) {
    for (const node of nodes) {
      if (!channelFileAllowed(node.path)) continue
      if (node.kind === 'dir') collect(node.children)
      else if (node.size <= 5 * 1024 * 1024) files.push(node.path)
    }
  }
  collect(tree)
  return { files, truncated }
}
