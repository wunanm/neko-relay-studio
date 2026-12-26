// Test data only. No archived task is ever created by the application.
export function archiveFixture(workspacePath: string) {
  return {
    id: 'task-bootstrap-001',
    workspacePath,
    title: '只读归档',
    command: '保存旧任务',
    stage: 'IN_REVIEW',
    updatedAt: '2023-01-01T00:00:00.000Z',
    timeline: [{ title: '旧版记录' }],
    artifacts: [],
    reviewChecklist: [],
  }
}
