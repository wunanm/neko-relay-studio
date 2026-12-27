import { loadBaseline } from './baseline.mts'
import { listMemberWorkspaces, resumeMemberWorkspace, reviewMember } from './checkpoint.mts'
import { readRecord, stale } from './journal.mts'
import { diffManifest, scanManifest, sha256 } from './manifest.mts'
import { workspacePolicy } from './materialize.mts'
import { fail } from './policy.mts'

// Match a touched path, its parents and its descendants, including Windows case aliases.
const key = (name: string) => name.toUpperCase()
function ancestors(name: string) {
  const parents = []
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) parents.push(name.slice(0, i))
  return parents
}

function pathIndex(paths: string[]) {
  const exact = new Map(),
    children = new Map()
  for (const name of paths) {
    const normalized = key(name)
    exact.set(normalized, name)
    for (const parent of ancestors(normalized)) if (!children.has(parent)) children.set(parent, name)
  }
  return (name: string) => {
    const normalized = key(name)
    for (const p of [normalized, ...ancestors(normalized)]) if (exact.has(p)) return exact.get(p)
    return children.get(normalized)
  }
}

async function sourceState(
  project: string,
  baseline: Awaited<ReturnType<typeof import('./baseline.mts').baselineManifest>>,
  signal?: AbortSignal
) {
  const directories = new Map()
  const manifest = await scanManifest(project, {
    ...workspacePolicy(baseline, project),
    signal,
    onDirectory: (name) => directories.set(key(name), name),
  })
  const digest = sha256(JSON.stringify([manifest.baselineHash, manifest.excluded, [...directories.values()]]))
  return { manifest, directories, digest }
}

// This gate never writes the user's tree. A review is scoped to exact member revisions.
export type ReviewRoots = { project: string; store: string; workspaces: string; signal?: AbortSignal }

export async function reviewWorkspaces({
  project,
  store,
  workspaces,
  members,
  signal,
}: ReviewRoots & { members: { id: string; revision: number }[] }) {
  if (!Array.isArray(members) || !members.length || new Set(members.map((m) => m.id)).size !== members.length)
    fail('INVALID_MEMBERS', '必须提供非重复的工作区版本。')
  const results = []
  for (const { id, revision } of members) {
    const member = await reviewMember({ project, store, workspaces, id, revision, signal })
    if (
      results.length &&
      (member.workspace.taskId !== results[0].workspace.taskId ||
        member.original.manifestHash !== results[0].original.manifestHash)
    )
      fail('WORKSPACE_MISMATCH', '成员必须来自同一任务和同一份基线。')
    results.push(member)
  }
  const baseline = await loadBaseline(store, results[0].original, { signal })
  const first = await sourceState(project, baseline, signal)
  const externalChanges = diffManifest(baseline, first.manifest)
  const external = pathIndex(externalChanges.map((c) => c.path))
  const excluded = pathIndex(first.manifest.excluded.map((e) => e.path))
  const conflicts = [],
    drafts = [],
    prior = []
  for (const { workspace, changes, sinceCheckpoint } of results) {
    const { id } = workspace
    if (sinceCheckpoint.length) drafts.push(id)
    for (const change of changes) {
      const name = change.path
      const userPath = external(name)
      const blocked = excluded(name) ?? first.directories.get(key(name))
      if (userPath) conflicts.push({ kind: 'user', id, path: name, otherPath: userPath })
      else if (blocked) conflicts.push({ kind: 'occupied', id, path: name, otherPath: blocked })
      for (const other of prior) {
        const otherPath = other.match(name)
        if (otherPath) conflicts.push({ kind: 'member', id, path: name, otherId: other.id, otherPath })
      }
    }
    prior.push({ id, match: pathIndex(changes.map((c) => c.path)) })
  }
  const second = await sourceState(project, baseline, signal)
  if (first.digest !== second.digest) fail('WORKSPACE_CHANGED', '检查过程中原项目发生变化，请重新检查。')
  const refs = results.map(({ workspace: { id, revision, checkpointId } }) => ({
    id,
    revision,
    checkpointId,
  }))
  for (const { id, revision } of refs) {
    if ((await readRecord(store, id))?.revision !== revision) stale()
  }
  const ready = !externalChanges.length && !conflicts.length && !drafts.length
  return {
    ready,
    externalChanges,
    conflicts,
    drafts,
    members: results,
    reviewHash: ready ? sha256(JSON.stringify([baseline.id, refs, first.digest])) : null,
  }
}

// Re-read from disk; a previously returned "ready" flag alone is never authorization.
export async function verifyReview(
  options: Parameters<typeof reviewWorkspaces>[0],
  reviewHash: string | null
) {
  const review = await reviewWorkspaces(options)
  if (!review.ready || !reviewHash || reviewHash !== review.reviewHash)
    fail('REVIEW_BLOCKED', '原项目或成员成果已变化，或存在冲突及未保存的草稿。')
  return review
}

// The task owner supplies the expected logical workspace IDs. Never silently
// shrink the team if one journal is damaged or missing during a restart.

export async function resumeTeam({
  project,
  store,
  workspaces,
  taskId,
  workspaceIds,
  git,
  signal,
}: ReviewRoots & { taskId: string; workspaceIds: string[]; git?: string | null }) {
  if (
    typeof taskId !== 'string' ||
    !taskId ||
    !Array.isArray(workspaceIds) ||
    !workspaceIds.length ||
    new Set(workspaceIds).size !== workspaceIds.length
  )
    fail('INVALID_MEMBERS', '请提供任务及完整的成员工作区标识。')
  const roots = { project, store, workspaces }
  const records = new Map((await listMemberWorkspaces(roots)).map((w) => [w.id, w]))
  const team = workspaceIds.map((id) => {
    const w = records.get(id)
    if (!w || 'error' in w || w.taskId !== taskId)
      fail('WORKSPACE_MISMATCH', '无法确认任务的全部工作区，请检查恢复记录。')
    return w
  })
  if (team.some((w) => w.baselineId !== team[0].baselineId))
    fail('WORKSPACE_MISMATCH', '恢复成员不共享同一基线。')
  const recovered = []
  for (const { id, revision } of team)
    recovered.push(await resumeMemberWorkspace({ ...roots, id, revision, git, signal }))
  const review = await reviewWorkspaces({ ...roots, members: recovered.map((r) => r.workspace), signal })
  return { recovered, review }
}
