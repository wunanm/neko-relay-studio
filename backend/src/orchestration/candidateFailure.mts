import { createHash } from 'node:crypto'
import type { JobState, ProjectSettings, TrialAttempt, TurnResult } from '../contracts.mjs'

// Compare only authorized outputs to the approved bytes. A null baseline is an
// absent path, so even an empty new file differs from it. Never read live disk.
export function hasProjectDiff(
  project: ProjectSettings,
  documents: Record<string, string | null> | undefined
) {
  if (!documents || !project?.baseline || !project.files) return false
  return project.files.some((file) => {
    if (!Object.hasOwn(documents, file) || !Object.hasOwn(project.baseline, file)) return false
    const value = documents[file]
    if (project.writebackSource && Object.hasOwn(project.writebackSource, file))
      return project.writebackSource[file] !== value
    const digest = value === null ? null : createHash('sha256').update(value).digest('hex')
    return digest !== project.baseline[file]
  })
}

// Only a complete, single-author submission can be rejected here. Standalone
// checks may validate the original, and teammates may change other files.
export function unchangedSubmission(
  state: JobState | undefined,
  files: Record<string, string | null>
): TurnResult | undefined {
  if (
    !state?.planning?.conversationExecution ||
    state.plan?.nodes.filter((n) => n.writeScope.length).length !== 1 ||
    !state.project?.files.length ||
    !state.project.files.every((file) => Object.hasOwn(files, file)) ||
    hasProjectDiff(state.project, files)
  )
    return
  const file = state.project.files[0]
  return {
    files,
    status: 'failed',
    reason: 'DRAFT_CHECK_FAILED',
    checks: [{ file, passed: false }],
    targetChecks: [
      {
        file,
        kind: 'text',
        contentHash: state.project.baseline?.[file] ?? undefined,
        passed: false,
        status: 'failed',
        detail: '提交内容与原文件相同。请按需求在已授权范围内完成实际修改。',
      },
    ],
  }
}

// Keep the rejected files only for local checks with a specific, correctable
// diagnostic. Unsettled transport failures never enter this repair path.
export function checkedCandidateFailure(reason?: string) {
  return reason === 'TYPE_CHECK_FAILED' || reason === 'INVALID_SYNTAX' || reason === 'DRAFT_CHECK_FAILED'
}

export function repairFiles(attempt?: TrialAttempt) {
  return attempt?.checks
    ?.filter((c) => !c.passed)
    .map(({ file }) => {
      const failed = attempt.targetChecks?.find(
        (c) => c.file === file && (c.status === 'failed' || (!c.status && !c.partial && !c.passed))
      )
      return failed?.detail ? `${file} ${failed.detail}` : file
    })
}
