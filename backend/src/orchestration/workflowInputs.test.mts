import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { JobRecord, StepSpec } from '../contracts.mjs'
import { authoringHints } from './authoringHints.mts'
import { verifyTargeted } from './targetedChecks.mts'

const file = '.github/workflows/build.yaml'
const planHash = 'a'.repeat(64)
function job(command = '创建 CI，报告运行器版本') {
  const source: Record<string, string> = {}
  const baseline: Record<string, string | null> = { [file]: null }
  return {
    command,
    orchestration: {
      planVersion: 2,
      planHash,
      approvals: [{ gate: 'plan', status: 'approved', planVersion: 2, planHash }],
      planning: { conversationExecution: true, native: true, files: [file], references: [] as string[] },
      project: { files: [file], references: [] as string[], source, baseline },
    },
  }
}
const checkout = '      - uses: actions/checkout@v4'
const setup = '      - uses: actions/setup-node@v5\n        with:\n          node-version-file: '
const diagnostic =
  '      - run: |\n          echo "node: $(node --version)"\n          echo "npm: $(npm --version)"'
function workflow(version: string, before = [diagnostic, checkout]) {
  return [
    'on: workflow_dispatch',
    'jobs:',
    '  smoke:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    ...before,
    setup + version,
  ].join('\n')
}
async function run(body: string, task = job()) {
  const unexpected = async (): Promise<never> => {
    throw Error('no project read or execution allowed')
  }
  return verifyTargeted(
    task as unknown as JobRecord,
    { status: 'succeeded', files: { [file]: body } },
    unexpected,
    unexpected
  )
}

test('new CI / unsupported literal version-file requires a scoped correction without disclosing names', async () => {
  for (const input of ['private-input.txt', "'tools/.node-version'", './.nvmrc']) {
    const task = job()
    const denied: string[] = []
    for (const map of [task.orchestration.project.source, task.orchestration.project.baseline])
      Object.defineProperty(map, input, {
        get() {
          denied.push(input)
          throw new Error('unapproved lookup')
        },
      })
    const result = await run(workflow(input), task)
    assert.equal(result.status, 'failed')
    assert.equal(result.reason, 'DRAFT_CHECK_FAILED')
    assert.ok(result.targetChecks?.some((c) => c.kind === 'yaml' && c.passed))
    const check = result.targetChecks?.find((c) => c.status === 'failed')
    assert.match(check?.detail ?? '', /node-version-file.*快照/)
    assert.doesNotMatch(check?.detail ?? '', /private|tools|\.nvmrc|不存在|缺失/)
    assert.deepEqual(denied, [])
  }
})

test('new CI / matching approved source required, allowing a pinned reference', async () => {
  const task = job()
  const p = task.orchestration.project
  p.source['runtime.txt'] = '22'
  p.baseline['runtime.txt'] = createHash('sha256').update('22').digest('hex')
  const draft = workflow('runtime.txt')
  assert.equal((await run(draft, task)).status, 'failed')
  p.references.push('runtime.txt')
  task.orchestration.planning.references.push('runtime.txt')
  assert.equal((await run(draft, task)).status, 'succeeded')
  p.source['runtime.txt'] = '24'
  assert.equal((await run(draft, task)).status, 'failed')
  assert.equal((await run(draft, job('创建 CI，使用 runtime.txt'))).status, 'succeeded')
})

test('new CI / no guessing what a previous step or expression supplies', async () => {
  const gen = '      - run: echo 22 > versions'
  const action = '      - uses: acme/provider@v3'
  for (const sample of [
    workflow('versions', [checkout, gen]),
    workflow('versions', [checkout, action]),
    workflow('versions', [`${checkout}\n        with:\n          repository: org/tool`]),
    workflow('versions', [checkout, '      - run: ./setup']),
    workflow('$' + '{{ matrix.version }}'),
    workflow('../private'),
    workflow('/tmp/build'),
    `${workflow('versions')}\n          node-version: 20`,
    workflow('versions').replace('uses: actions/setup-node', 'if: false\n        uses: actions/setup-node'),
    workflow('versions').replace('actions/setup-node', 'vendor/setup-node'),
  ])
    assert.equal((await run(sample)).status, 'succeeded', sample)
})

test('new CI / skip existing, stale or unapproved snapshots', async () => {
  for (const prepare of [
    (t: ReturnType<typeof job>) => {
      t.orchestration.approvals = []
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.planVersion++
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.planHash = 'b'.repeat(64)
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.project.baseline[file] = 'c'.repeat(64)
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.project.files = []
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.planning.native = false
    },
    (t: ReturnType<typeof job>) => {
      t.orchestration.approvals.push({ ...t.orchestration.approvals[0], status: 'rejected' })
    },
  ]) {
    const task = job()
    prepare(task)
    assert.equal((await run(workflow('versions'), task)).status, 'succeeded')
  }
})

test('new CI / guidance stays confined to new workflow files', () => {
  const task = job() as unknown as JobRecord
  const prompt = (f: string) =>
    authoringHints(task.orchestration, { writeScope: [f], goal: '打印 Node/npm 版本' } as unknown as StepSpec)
  assert.match(prompt(file), /新工作流.*未确认环境.*工具版本.*运行器/)
  assert.doesNotMatch(prompt(file), /node-version-file|setup-node/)
  assert.doesNotMatch(prompt('config/app.yaml'), /新工作流|workflow_dispatch|未确认环境/)
})
