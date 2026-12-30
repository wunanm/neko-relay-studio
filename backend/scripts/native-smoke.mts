import { stepFixture, taskFixture } from '../src/orchestration/sparseFixture.mts'
// Explicit live check. Uses the local Codex or Agy subscription and a disposable project.
import './verification-temp.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCatTeam } from '../src/orchestration/drivers/antigravity/agent.mts'
import { codexAgent } from '../src/orchestration/drivers/codex/agent.mts'
import { authorizeNative, runNativeStep } from '../src/orchestration/native.mts'

if (process.argv[2] !== '--live') throw Error('Explicit --live required')
const dir = await mkdtemp(path.join(tmpdir(), 'neko-smoke-'))
const home = path.join(dir, 'home'),
  workspacePath = path.join(dir, 'original')
await mkdir(workspacePath)
const cat = process.argv[3] === '--cat'
const file = cat ? 'index.html' : 'answer.js'
const original = path.join(workspacePath, file)
const before = cat ? '<p>1</p>' : 'module.exports=1;'
await writeFile(original, before)
if (!cat)
  await writeFile(
    path.join(workspacePath, 'test.js'),
    "require('node:assert/strict').equal(require('./answer'),42);"
  )
const task = {
  id: 'smoke',
  workspacePath,
  orchestration: {
    project: {} as {
      nativeBase?: Awaited<ReturnType<typeof authorizeNative>>
      suite?: { cases: { kind: string }[] }
    },
    invocations: [] as { id: string; native?: { resumed?: boolean; threadId?: string } }[],
    outputs: {},
  },
}
const s = task.orchestration
s.project.nativeBase = await authorizeNative(home, task, { baseline: {} }, {})
const node = stepFixture({ id: 'step', dependsOn: [], writeScope: [file] })
if (cat) s.project.suite = { cases: [{ kind: 'browser' }] }
const agent = cat
  ? createCatTeam().members.find((a) => a.agentId === 'neko:gemini-4-neon-medium')
  : codexAgent({ effort: 'low' })
assert(agent)
for (const prompt of cat
  ? [
      '仅修改 index.html，把段落数字 1 改为 42。不要运行命令或访问其他文件。完成只回复 OK。',
      '保留上轮编辑，不修改文件，不运行命令，回复上轮修改后的数字即可。',
    ]
  : [
      'Only in this workspace run node test.js, diagnose the failing assertion, fix answer.js only, rerun node test.js and report briefly. Do not use network or git.',
      'Same workspace. No edits. Run node test.js once more, then reply with its exit code.',
    ]) {
  const initialCall = {
      id: String(s.invocations.length),
      agentId: agent.agentId,
      modelId: agent.modelId,
      connection: { ...agent.connection },
    },
    call: typeof initialCall & { native?: { resumed?: boolean; threadId?: string } } = initialCall
  const result = await runNativeStep({
    home,
    task: taskFixture(task),
    node,
    agent,
    call,
    record(session, event) {
      assert(
        session &&
          typeof session === 'object' &&
          event &&
          typeof event === 'object' &&
          'kind' in event &&
          'status' in event
      )
      call.native = { ...session }
      console.log(event.kind, event.status)
    },
    request: {
      prompt,
      images: [],
      signal: AbortSignal.timeout(150000),
      bindAccount() {
        return true
      },
      onRequestId() {},
    },
  })
  console.log(result.status, result.reason, result.usage)
  assert.equal(result.status, 'succeeded')
  const value = result.nativeFiles?.[file]
  assert(typeof value === 'string')
  assert.match(value, /42/)
  if (cat) assert.ok(result.usage && result.usage.input >= 0)
  s.invocations.push(call)
}
assert.ok(s.invocations[1].native?.resumed)
assert(s.invocations[0].native?.threadId)
assert.equal(s.invocations[0].native.threadId, s.invocations[1].native.threadId)
assert.equal(await readFile(original, 'utf8'), before)
await rm(dir, { recursive: true, force: true })
