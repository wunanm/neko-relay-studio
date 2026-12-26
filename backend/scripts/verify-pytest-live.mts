import type { Invocation, Ledger } from './verification-evidence.mjs'
import { evidence as readEvidence } from './verification-evidence.mjs'
// Opt-in real-provider acceptance, completely separate from product runtime.
// Only the fixture builder creates tests, before plan creation and B0.
import { verificationRoot } from './verification-temp.mjs'
import { createOrchestrationApi } from '../src/orchestration/api.mjs'
import { bailianResources } from '../src/orchestration/ledger.mjs'
import { scanManifest, sha256 } from '../src/orchestration/workspace/manifest.mjs'
import { pythonPlan, preparePython } from '../src/orchestration/pythonEnv.mjs'
import { runPytest } from '../src/orchestration/pytest.mjs'
import { readFile, writeFile, mkdtemp, cp, readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import path from 'node:path'

const [mode, source] = process.argv.slice(2)
assert.equal(mode, '--live')
assert(source && path.isAbsolute(source))
const upstream = (await scanManifest(source)).baselineHash
const dir = await mkdtemp(path.join(verificationRoot, 'pytest-live-'))
const site = path.join(dir, 'site')
const save = (name: string, value: unknown) =>
  writeFile(path.join(dir, `${name}.json`), JSON.stringify(value, null, 2))
const files = ['src/click/parameter_info.py', 'src/click/command_tree.py', 'src/click/catalog.py']
const reference = 'tests/test_command_catalog.py'
const cases = `"""Customer acceptance contract, supplied before the work starts."""
import json
import pytest
import click

def tree():
    def trap(*a, **kw):
        raise AssertionError("callbacks must not run")
    root = click.Group("主程序", callback=trap)
    leaf = click.Command("do", callback=trap, params=[
        click.Argument(["file"]),
        click.Option(["-p", "--port"], type=int, required=True),
        click.Option(["--secret"], hidden=True),
        click.Option(["--quiet/--loud"]),
    ])
    group = click.Group("admin")
    group.add_command(leaf, "push")
    group.add_command(click.Command("ghost", hidden=True))
    root.add_command(click.Command("z"))
    root.add_command(group)
    root.add_command(click.Group("internal", hidden=True, commands={"x": leaf}))
    root.add_command(leaf, "alias")
    return root, leaf

def test_parameters():
    from click.parameter_info import describe_parameters
    root, leaf = tree()
    assert describe_parameters(leaf) == [
        {"kind": "argument", "name": "file", "required": True, "flags": []},
        {"kind": "option", "name": "port", "required": True, "flags": ["-p", "--port"]},
        {"kind": "option", "name": "quiet", "required": False, "flags": ["--quiet", "--loud"]},
    ]
    assert describe_parameters(root) == []

def test_parameters_fresh():
    from click.parameter_info import describe_parameters
    _, leaf = tree()
    describe_parameters(leaf)[1]["flags"].append("bad")
    assert "bad" not in leaf.params[1].opts

def test_tree():
    from click.command_tree import walk_commands
    root, leaf = tree()
    pairs = list(walk_commands(root))
    assert [p for p, c in pairs] == [("主程序",), ("主程序","admin"), ("主程序","admin","push"), ("主程序","alias"), ("主程序","z")]
    assert pairs[2][1] is pairs[3][1] is leaf
    assert list(walk_commands(click.Command("x", hidden=True))) == []

def test_cycle():
    from click.command_tree import walk_commands
    root, _ = tree()
    root.commands["admin"].add_command(root, "again")
    with pytest.raises(ValueError):
        list(walk_commands(root))

def test_catalog():
    from click.catalog import export_catalog
    from click.parameter_info import describe_parameters
    root, leaf = tree()
    obj = json.loads(export_catalog(root))
    assert [item["path"] for item in obj] == [["主程序"],["主程序","admin"],["主程序","admin","push"],["主程序","alias"],["主程序","z"]]
    assert obj[3] == {"path":["主程序","alias"],"parameters":describe_parameters(leaf)}
    assert obj[0] == {"path":["主程序"],"parameters":[]}
    assert export_catalog(root) == json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",",":"))
    assert list(root.commands) == ["z","admin","internal","alias"]

def test_empty():
    from click.catalog import export_catalog
    assert export_catalog(click.Command("hidden", hidden=True)) == "[]"
`
const command = [
  '为这个真实 Python 命令行框架新增可供文档站点消费的命令目录导出功能。使用现有 Click Command、Group、Argument、Option 类型，兼容项目 Python 版本。禁止执行回调、改变命令对象或依赖树，不改测试和配置。',
  '恰好三个步骤，各一个文件。前两步并行，第三步依赖前两步。第一步 developer 在 ' +
    files[0] +
    ' 实现 describe_parameters(command)，返回按声明顺序的公开参数字典列表，字段 kind 为 argument 或 option、name、required 布尔、flags 为选项主次拼写的独立列表，位置参数为空列表。不生成隐式帮助选项。',
  '第二步 backend 在 ' +
    files[1] +
    ' 实现 walk_commands(root)，按深度优先先序返回 (路径元组, 命令对象) 可迭代对象。含根名，按注册名升序递归静态 Group.commands，路径保留别名。跳过隐藏节点及子树，允许同一对象不同路径复用，祖先循环抛 ValueError。',
  '第三步 integrator 在 ' +
    files[2] +
    ' 实现 export_catalog(root)，调用前两模块，把每条命令导出为 path 数组与 parameters 两个键的记录，按遍历顺序组成数组，返回紧凑、键排序、保留 Unicode 的 JSON 字符串。',
  '只交付指定的三个模块，验收契约见 ' +
    reference +
    '，上游测试也必须通过。并行阶段只自测本模块相关用例，集成再联测。',
].join('\n')
async function version() {
  const base = path.resolve(import.meta.dirname, '../src')
  const hashes: Record<string, string> = {}
  for (const f of (await readdir(base, { recursive: true }))
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
    .sort())
    hashes[f] = sha256(await readFile(path.join(base, f)))
  return sha256(JSON.stringify([hashes, sha256(await readFile(import.meta.filename)), process.version]))
}
const freeze = await version()
await cp(source, site, { recursive: true, errorOnExist: true, force: false })
assert.equal((await scanManifest(site)).baselineHash, upstream)
await writeFile(path.join(site, reference), cases, { flag: 'wx' })
const before = await scanManifest(site)
assert(files.every((f) => !before.files[f]))
const cat = 'neko:gemini-4-neon-medium',
  ids = ['dsh', cat, 'codex'],
  maxWallMs = 1200000
const budgets = {
  maxIntegrationTokens: 180000,
  maxCalls: 40,
  maxWallMs,
  maxCost: { currency: 'CNY', amount: 0.5 },
}
const team = {
  mode: 'fixed',
  size: 3,
  parallelism: 2,
  roles: { dsh: 'developer', [cat]: 'backend', codex: 'integrator' },
  alternates: [],
}
const config = { pythonExecutable: process.env.NEKO_TEST_PYTHON, pythonWheels: process.env.NEKO_TEST_WHEELS }
const bind = await pythonPlan({ ...config, root: site })
const start = Date.now()
await save('baseline', { before, freeze, upstream, command, team, budgets, bind, start })
console.log('directory', dir, 'B0', before.baselineHash, 'freeze', freeze)
const resources = await bailianResources(process.env)
assert(resources?.direct)
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  resources,
  ...config,
  env: { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' },
})
async function req(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  if (r.status >= 400) throw Error(`${r.body.code} ${r.body.error}`)
  return readEvidence(r.body)
}
const base = '/api/orchestration/tasks'
try {
  await api.start()
  const available = (await req('/api/orchestration/registry')).agents
  assert(ids.every((id) => available.some((a) => a.agentId === id && a.health.status === 'available')))
  const { task } = await req(base, {
    title: 'Python 命令目录 · v2.6.2',
    command,
    workspacePath: site,
    mode: 'smart',
    idempotencyKey: randomUUID(),
    planning: {
      engineering: true,
      native: true,
      adapter: 'python',
      pytest: true,
      files,
      references: [reference],
    },
    team,
    selection: { candidates: ids, preferred: ['codex'] },
    automation: { maxReworks: 2, autoDeliver: false },
    budgets,
    unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
  })
  const route = `${base}/${task.id}`
  let last = '',
    granted = false,
    approved = false,
    merged = false
  for (;;) {
    await delay(1000)
    const { task: t } = await req(route),
      s = t.orchestration
    const calls = s.invocations.map((c: Invocation) => ({
      agent: c.agentId,
      model: c.modelId,
      kind: c.kind,
      node: c.nodeId,
      status: c.status,
      reason: c.reason,
      usage: c.usage,
      workspace: c.native?.id,
      resumed: c.native?.resumed,
      events: c.activity?.length,
    }))
    const status = JSON.stringify([s.status, s.blockedReason, s.failureReason, calls.length, calls.at(-1)])
    if (status !== last) {
      console.log(Math.round((Date.now() - start) / 1000), status)
      last = status
      const ledger = (await req(`${route}/ledger`)).ledger.map(
        ({
          agentId,
          phase,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheReadTokens,
          estimatedCny,
        }: Ledger) => ({
          agentId,
          phase,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheReadTokens,
          estimatedCny,
        })
      )
      await save('report', {
        seconds: Math.round((Date.now() - start) / 1000),
        status: s.status,
        reason: s.failureReason ?? s.blockedReason,
        calls,
        ledger,
        assignments: s.assignments,
        build: s.buildResult,
        tests: s.testResult,
        repairs: s.repairs,
        plan: s.plan,
        subject: s.subjectHash,
        freeze,
      })
    }
    const body = { expectedUpdatedAt: t.updatedAt, idempotencyKey: randomUUID() }
    if (s.status === 'awaiting_approval' && !granted) {
      await req(`${route}/grants`, {
        ...body,
        reason: '授权本次 Python 工程真实成员验收',
        kind: 'unknown_quota',
        providerId: 'bailian',
        connection: resources.accounts[0],
        resourceKeys: [resources.direct.modelId],
        limits: { maxCalls: 22, maxWallMs },
        expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
      })
      granted = true
      continue
    }
    if (s.status === 'awaiting_approval' && !approved) {
      assert(s.planning.native && t.workspacePath === site && s.project.pytest.hash === bind.hash)
      assert.deepEqual([...s.project.files].sort(), [...files].sort())
      assert.deepEqual(s.project.references, [reference])
      assert.equal(s.plan.nodes.length, 3)
      for (const n of s.plan.nodes) {
        const i = files.indexOf(n.writeScope[0])
        assert(i >= 0 && n.writeScope.length === 1)
        assert.equal(s.assignments[n.id], ids[i])
        assert.equal(n.dependsOn.length, i === 2 ? 2 : 0)
      }
      assert.equal((await scanManifest(site)).baselineHash, before.baselineHash)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          gate: 'plan',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
        },
      })
      approved = true
      continue
    }
    if (s.status === 'awaiting_merge_approval' && !merged) {
      assert(
        approved &&
          t.workspacePath === site &&
          s.testResult?.status === 'passed' &&
          s.buildResult?.status === 'passed'
      )
      assert.equal(s.testResult.baselineHash, before.baselineHash)
      assert.equal(s.testResult.discovered, 656)
      assert.equal(s.testResult.passed, 643)
      assert.equal(s.testResult.skipped, 13)
      assert.equal((await scanManifest(site)).baselineHash, before.baselineHash)
      assert.equal(await version(), freeze)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          gate: 'merge',
          decision: 'approve',
          subjectHash: s.subjectHash,
          planVersion: s.planVersion,
          planHash: s.planHash,
        },
      })
      merged = true
      continue
    }
    if (s.status === 'completed' && merged) break
    if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused', 'awaiting_test'].includes(s.status))
      throw Error(`Stopped: ${s.status}`)
    if ((approved && s.status === 'awaiting_approval') || Date.now() - start > maxWallMs + 120000)
      throw Error('Approval or timeout')
  }
  const after = await scanManifest(site)
  for (const [f, entry] of Object.entries(before.files)) assert.deepEqual(after.files[f], entry)
  assert.deepEqual(
    Object.keys(after.files)
      .filter((f) => !before.files[f])
      .sort(),
    [...files].sort()
  )
  assert.equal((await scanManifest(source)).baselineHash, upstream)
  await save('after', after)
  const root = path.join(dir, 'retest')
  await cp(site, root, { recursive: true })
  const signal = AbortSignal.timeout(240000)
  const python = await preparePython({ ...config, root, signal, plan: bind })
  try {
    const test = await runPytest(python, root, files, signal)
    await save('retest', test)
    assert.equal(test.status, 'passed')
    assert.equal(test.passed, 643)
    console.log('PASS original preserved, frozen product, fresh delivered copy', test.detail)
  } finally {
    await python.dispose()
  }
} finally {
  api.close()
}
