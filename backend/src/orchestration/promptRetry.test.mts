import assert from 'node:assert/strict'
import test from 'node:test'
import type { JobRecord, RuntimeMember, StepSpec } from '../contracts.mjs'
import { promptFor } from './engine/promptBuilder.mts'

function retryPrompt(role: string, retryReason?: string, structuredReview = false) {
  const file = 'src/total.ts'
  const node: StepSpec = {
    id: 'step',
    role,
    dependsOn: [],
    writeScope: role === 'developer' ? [file] : [],
  }
  const task = {
    command: '修复 src/total.ts',
    orchestration: {
      workflow: 'independent_review',
      plan: { nodes: [node], strategy: 'team' },
      nodeStates: { step: { status: 'pending', retryReason } },
      project: { files: [file], source: { [file]: 'export const total = 0' } },
      documents: { [file]: 'export const total = 1' },
    },
  } as unknown as JobRecord
  return promptFor(task, node, { agentId: 'reviewer', structuredReview } as RuntimeMember)
}

for (const structured of [true, false]) {
  test(`review-only retries keep the ${structured ? 'structured' : 'plain'} verdict contract`, () => {
    const first = retryPrompt('reviewer', undefined, structured)
    assert.match(first, structured ? /quote/ : /PASS/)
    for (const reason of ['INVALID_REVIEW', 'REVIEW_UNPROVEN', 'OUTPUT_LIMIT']) {
      const prompt = retryPrompt('reviewer', reason, structured)
      assert.doesNotMatch(prompt, /<<<FILE:|<<<END_FILE>>>|assigned/)
      assert.equal(prompt, first)
    }
  })
}

test('read-only steps keep their advisory contract when an earlier response was truncated', () => {
  for (const role of ['architect', 'analyst']) {
    const prompt = retryPrompt(role, 'OUTPUT_LIMIT')
    assert.doesNotMatch(prompt, /<<<FILE:|<<<END_FILE>>>/)
    assert.equal(prompt, retryPrompt(role))
  }
})

test('a writer still receives the complete-file recovery instructions', () => {
  for (const reason of ['OUTPUT_LIMIT', 'INVALID_FILE_BLOCKS', 'TOOL_LIMIT']) {
    const prompt = retryPrompt('developer', reason)
    assert.ok(prompt.startsWith(retryPrompt('developer')))
    assert.ok(prompt.includes(reason))
    assert.match(prompt, /本轮只输出 assigned 的完整文件.*<<<FILE: 路径>>>.*<<<END_FILE>>>/)
  }
})
