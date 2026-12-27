import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { randomUUID } from 'node:crypto'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/components/taskSetup/createSubmission.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'cjs',
  external: ['../../services/core'],
})
type SubmittedTask = {
  context?: unknown
  planning: { generateTests: boolean; proposeFiles: boolean }
  budgets: { maxCalls: number; maxCost: { amount: number } }
  selection: { candidates: string[] }
}
function setup() {
  const posted: Array<{ key: string; body: SubmittedTask }> = []
  const module: {
    exports: {
      createSubmission?: (
        plan: object
      ) => (title: string, path: string, goal: string, attachments?: unknown) => Promise<unknown>
    }
  } = { exports: {} }
  const create = async (body: SubmittedTask & { idempotencyKey: string }) => {
    const key = body.idempotencyKey
    assert.match(key, /^[a-f0-9-]{36}$/)
    posted.push({ body, key })
    return { task: { id: key } }
  }
  runInNewContext(outputFiles[0].text, {
    module,
    require: () => ({ core: { create } }),
    window: {},
    crypto: { randomUUID },
  })
  const noop = () => {}
  const projectPlan = {
    project: true,
    strategy: 'review_loop',
    dual: true,
    files: 'a.ts， b.ts',
    refs: ' c.ts ',
    testFile: 'check.ts',
    memory: {},
    setPreference: noop,
    setFiles: noop,
    discover: noop,
    excludePaths: noop,
    setChanges: noop,
    setSecond: noop,
    setTestFile: noop,
    setRefs: noop,
    setAcceptance: noop,
    setAutoWrite: noop,
    setEngineering: noop,
    setNative: noop,
  }
  const membership = {
    primary: { agentId: 'first' },
    secondary: { agentId: 'second' },
    request: {},
    mcp: {},
    external: [],
    confirm: noop,
    setRework: noop,
    team: { pool: ['first', 'second'], maxCalls: 7, settings: { mode: 'auto' } },
  }
  const input = { channelId: 'group', channelRevision: 5 }
  const { createSubmission } = module.exports
  assert.ok(createSubmission)
  const submit = (attachments?: unknown) =>
    createSubmission({ membership, projectPlan, input, ready: true })('title', 'project', 'goal', attachments)
  return { submit, posted, membership, projectPlan }
}
test('channel task carries approved seats, review budget, scope and explicit merge approval', async () => {
  const { submit, posted } = setup()
  await submit()
  const { body } = JSON.parse(JSON.stringify(posted[0]))
  assert.equal(body.channelRevision, 5)
  assert.equal(body.channelId, 'group')
  assert.deepEqual(body.project.members, ['first', 'second'])
  assert.deepEqual(body.project.files, ['a.ts', 'b.ts'])
  assert.deepEqual(body.project.references, ['c.ts'])
  assert.equal(body.budgets.maxCalls, 4)
  assert.deepEqual(body.approvalPolicy, { plan: 'required', merge: 'required' })
})
test('no task on external consent mismatch, invalid review or manual attachment in discovery', async () => {
  const { submit, posted, membership, projectPlan } = setup()
  Object.assign(membership, { external: [membership.primary], binding: 'approved', permitted: 'old' })
  await assert.rejects(submit(), /外部成员授权/)
  membership.external = []
  Object.assign(projectPlan, { invalidBatch: true })
  await assert.rejects(submit(), /分批审阅/)
  Object.assign(projectPlan, { invalidBatch: false, exploring: true })
  await assert.rejects(submit({ images: [], files: ['x'], libraryIds: [] }), /手动附件/)
  assert.equal(posted.length, 0)
})
test('smart text omits material and test proposals, keeps selection and explicit cost limits', async () => {
  const { submit, posted, membership, projectPlan } = setup()
  Object.assign(projectPlan, { smart: true, textOnly: true, project: false })
  Object.assign(membership, { hasPriced: true, cost: '0.50' })
  await submit()
  const { body } = posted[0]
  assert.equal(body.context, undefined)
  assert.equal(body.planning.generateTests, false)
  assert.equal(body.planning.proposeFiles, false)
  assert.equal(body.budgets.maxCalls, 7)
  assert.equal(body.budgets.maxCost.amount, 0.5)
  assert.deepEqual(body.selection.candidates, ['first', 'second'])
})
