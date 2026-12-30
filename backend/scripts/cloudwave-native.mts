import assert from 'node:assert/strict'
import type { PlanNode } from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
import './verification-temp.mts'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCatTeam } from '../src/orchestration/drivers/antigravity/agent.mts'
import { codexAgent } from '../src/orchestration/drivers/codex/agent.mts'
import { bailianResources, quote } from '../src/orchestration/ledger.mts'
import { authorizeNative, nativeKey, nativePrompt, runNativeStep } from '../src/orchestration/native.mts'
import { committedMicros, estimate } from '../src/orchestration/settlement.mts'
import { textAgents } from '../src/orchestration/textAgents.mts'
import { toolExchange } from '../src/orchestration/toolExchange.mts'
import { visualPrompt, visualSchema } from '../src/orchestration/visualComparison.mts'
import { listMemberWorkspaces, saveCheckpoint } from '../src/orchestration/workspace/checkpoint.mts'

const [action, dir] = process.argv.slice(2)
if (action === 'prepare') {
  const db = new DatabaseSync(dir, { readOnly: true })
  const matches = db
    .prepare('SELECT body FROM core_tasks')
    .all()
    .map((x) => unpackTask(db, x.body))
    .filter((t) => t.title === '云汐音乐 · 三人集成与视觉验收' && t.orchestration.invocations.length === 21)
  db.close()
  if (matches.length !== 1) throw Error('Expected exactly one historical task')
  const [{ command, orchestration: s }] = matches
  const root = await mkdtemp(path.join(tmpdir(), 'neko-cloudwave-'))
  const workspacePath = path.join(root, 'original')
  await mkdir(workspacePath)
  for (const f of ['index.html', 'styles.css', 'art.js', 'music.js'])
    await writeFile(path.join(workspacePath, f), s.project.source[f], { flag: 'wx' })
  const task = {
    id: randomUUID(),
    command,
    workspacePath,
    orchestration: {
      plan: s.plan,
      assignments: s.assignments,
      planning: { acceptance: s.planning.acceptance },
      project: {
        nativeBase: undefined as Awaited<ReturnType<typeof authorizeNative>> | undefined,
        files: s.project.files,
        references: s.project.references,
        suite: s.project.suite,
      },
      outputs: {},
      invocations: [],
    },
  }
  task.orchestration.project.nativeBase = await authorizeNative(
    path.join(root, 'runtime'),
    task,
    { baseline: {} },
    {}
  )
  const target = path.join(
    path.dirname(dir),
    '.relay',
    'attachments',
    path.basename(s.context.attachments[0])
  )
  await writeFile(path.join(root, 'target.jpg'), await readFile(target))
  await writeFile(path.join(root, 'task.json'), JSON.stringify(task))
  console.log(root)
} else if (action === 'visual' || action === 'recheck') {
  const task = JSON.parse(await readFile(path.join(dir, 'task.json'), 'utf8'))
  const s = task.orchestration
  s.testResult = { visual: { caseId: s.project.suite.cases[0].id } }
  const reply = await codexAgent({ effort: 'low' }).run({
    prompt: visualPrompt(task),
    kind: 'visual_review',
    outputSchema: visualSchema,
    images: ['target.jpg', '0-1280.jpg', '0-390.jpg'].map((n) => path.join(dir, n)),
    signal: AbortSignal.timeout(150000),
    bindAccount() {
      return true
    },
    onDelta() {},
    onRequestId() {},
  })
  const { status } = reply,
    summary = 'summary' in reply ? reply.summary : undefined,
    usage = 'usage' in reply ? reply.usage : undefined
  await writeFile(path.join(dir, `${action}.json`), JSON.stringify({ status, summary, usage }), {
    flag: 'wx',
  })
  console.log(status, usage, summary)
  if (status !== 'succeeded' || !summary || JSON.parse(summary).issues.length) process.exitCode = 1
} else if (action === 'collect-cat') {
  const roots = {
    store: path.join(dir, 'runtime/base'),
    workspaces: path.join(dir, 'runtime/ws'),
    project: path.join(dir, 'original'),
  }
  const w = (await listMemberWorkspaces(roots)).find(
    (w) => 'memberId' in w && w.memberId === 'neko:gemini-4-neon-medium'
  )
  if (!w || 'error' in w) throw Error('Missing Gemini workspace')
  const saved = await saveCheckpoint({ ...roots, ...w })
  if (saved.changes.length !== 1 || saved.changes[0].path !== 'index.html')
    throw Error('Unexpected cat output')
  const html = await readFile(path.join(w.root, 'index.html'), 'utf8')
  if (!/src="shelf\.js"[\s\S]+src="app\.js"/.test(html)) throw Error('Missing script')
  await writeFile(path.join(dir, 'work2.json'), JSON.stringify({ files: { 'index.html': html } }), {
    flag: 'wx',
  })
} else if (action === 'work1') {
  const file = (name: string) => path.join(dir, name)
  const task = JSON.parse(await readFile(file('task.json'), 'utf8')),
    s = task.orchestration
  const node = s.plan.nodes.find((n: PlanNode) => n.id === 'work1')
  const resources = await bailianResources(process.env)
  assert(resources)
  const agent = textAgents(process.env, resources.accounts, resources.direct).find((a) => a.agentId === 'dsh')
  assert(agent)
  s.planVersion = 1
  const prompt =
    nativePrompt(task, node) +
    '\n只实现 shelf.js。通过 write_file 保存，check_js 检查后完成。不需要读取页面。'
  const calls = []
  const log = file('fish.json')
  await writeFile(log, '[]', { flag: 'wx' })
  for (let i = 0; i < 10; i++) {
    const remaining =
      500000 - calls.reduce((n, c) => n + committedMicros({ providerCallState: 'started', ...c }), 0)
    const pricing = quote(
      JSON.stringify(
        toolExchange(
          s,
          node,
          prompt,
          nativeKey(s, node, {
            ...agent,
            connection: {
              ...agent.connection,
              accountKey: agent.connection.accountKey,
              configVersion: agent.connection.configVersion,
            },
          })
        )
      ),
      { maxCost: { currency: 'CNY', amount: remaining / 1e6 } },
      0,
      4096
    )
    if (!pricing) throw Error('Budget limit')
    const initialCall = {
        id: randomUUID(),
        agentId: agent.agentId,
        modelId: agent.modelId,
        connection: agent.connection,
        quote: pricing,
        events: [] as unknown[],
      },
      call: typeof initialCall & {
        native?: { key: string; threadId?: string }
        requestId?: string
        estimateMicros?: number | null
      } = initialCall
    calls.push(call)
    await writeFile(log, JSON.stringify(calls))
    const result = await runNativeStep({
      home: file('runtime'),
      task,
      node,
      agent,
      call,
      record(session, event) {
        assert(
          session &&
            typeof session === 'object' &&
            'key' in session &&
            typeof session.key === 'string' &&
            event &&
            typeof event === 'object' &&
            'kind' in event &&
            'status' in event
        )
        call.native = { ...session, key: session.key }
        call.events.push(event)
        console.log(event.kind, event.status)
      },
      request: {
        prompt,
        quote: pricing,
        signal: AbortSignal.timeout(120000),
        onRequestId(id: string) {
          call.requestId = id
        },
      },
    })
    Object.assign(call, {
      usage: result.usage,
      receipt: result.receipt,
      status: result.status,
      reason: result.reason,
    })
    call.estimateMicros = estimate(call)
    await writeFile(log, JSON.stringify(calls))
    console.log(i, result.status, result.reason, result.usage, call.estimateMicros)
    if (result.status !== 'succeeded' || !result.usage) throw Error('Stopped after missing result or usage')
    s.invocations.push(call)
    assert(call.native)
    s.functionHistory = { work1: { key: call.native.key, messages: result.history } }
    if (!result.draft) {
      await writeFile(file('work1.json'), JSON.stringify({ files: result.nativeFiles }), { flag: 'wx' })
      break
    }
    s.workspaces = { work1: result.draft }
  }
} else {
  const file = (name: string) => path.join(dir, name)
  const task = JSON.parse(await readFile(file('task.json'), 'utf8'))
  const s = task.orchestration
  const codexFix = action.startsWith('fix-codex')
  const repair = action === 'fix-cat' || codexFix
  const node = s.plan.nodes.find((n: PlanNode) => n.id === (repair ? (codexFix ? 'work3' : 'work2') : action))
  if (repair) {
    const last = (await readdir(dir)).filter((n) => n.startsWith(`${node.id}-`) && n.endsWith('.json'))
    if (last.length !== 1) throw Error('Expected original member call')
    s.invocations.push(JSON.parse(await readFile(file(last[0]), 'utf8')))
    if (action === 'fix-codex-updated')
      s.outputs.work3 = JSON.parse(await readFile(file('before-work3.json'), 'utf8'))
    else if (!action.endsWith('-retry'))
      await writeFile(file(`before-${node.id}.json`), await readFile(file(`${node.id}.json`)), {
        flag: 'wx',
      })
  }
  if (!node) throw Error('Unknown step')
  const agentId = s.assignments[node.id]
  const agent =
    agentId === 'codex'
      ? codexAgent({ effort: 'medium' })
      : createCatTeam().members.find((m) => m.agentId === agentId)
  if (!agent) throw Error('Unsupported member')
  // Keep the original upstream snapshot for this repair. The sibling CSS fix is independent.
  for (const id of node.dependsOn)
    s.outputs[id] = JSON.parse(
      await readFile(
        file(`${(codexFix && action !== 'fix-codex-updated' && id === 'work2' ? 'before-' : '') + id}.json`),
        'utf8'
      )
    )
  const id = randomUUID(),
    started = Date.now()
  const initialCall = {
      id,
      agentId,
      modelId: agent.modelId,
      connection: { ...agent.connection, accountKey: agent.connection.accountKey as string | null },
      events: [] as unknown[],
    },
    call: typeof initialCall & {
      native?: { key: string; threadId?: string }
      requestId?: string
      status?: string
      reason?: string
      usage?: object
      duration?: number
    } = initialCall
  const record = (session: unknown, event: unknown) => {
    assert(
      session &&
        typeof session === 'object' &&
        'key' in session &&
        typeof session.key === 'string' &&
        event &&
        typeof event === 'object' &&
        'kind' in event &&
        'status' in event
    )
    call.native = { ...session, key: session.key }
    call.events.push(event)
    console.log(event.kind, event.status, 'file' in event ? event.file : '')
  }
  const result = await runNativeStep({
    home: file('runtime'),
    task,
    node,
    agent,
    call,
    record,
    request: {
      ...(codexFix
        ? {
            prompt:
              '继续上一轮。只改 app.js，真实视觉验收发现第四张封面印有落日列车而曲名雨夜霓虹。检查 art.js 的映射和 SVG 文本，对第4至8首都修正，复用原图，用霓虹城市给雨夜霓虹，确保每张封面、播放器与海报的 SVG 内嵌曲名及 aria 标签对应实际曲名（注意分字竖排与英文）。保留前三张。避免读取大段文件，node --check app.js 后简报。',
          }
        : {
            prompt: repair
              ? '继续上一轮，仅修复 index.html。验收发现歌手、榜单4和5、页脚小字对比度不达标。只需在 </head> 前插入 <style>.recommend-card .card-artist,#artistList small,.artist-card small,.rank,.rank-number,.chart-index,.track-index,footer,footer a{color:#565656!important} :nth-child(-n+3)>.rank{color:#b22022!important}</style>，不要改其他文件，不需要工具读取整个文件。宿主复测。完成回复 OK。'
              : nativePrompt(task, node) +
                '\n仅执行本步骤。可用 node --check 检查 JavaScript。视觉和交互由宿主统一验收。不要生成额外文件。',
            images: [],
          }),
      images: [],
      signal: AbortSignal.timeout(600000),
      bindAccount(info) {
        assert(
          info &&
            typeof info === 'object' &&
            'accountKey' in info &&
            (typeof info.accountKey === 'string' || info.accountKey === null)
        )
        call.connection.accountKey = info.accountKey
        return true
      },
      onRequestId(value: string) {
        call.requestId = value
      },
    },
  })
  Object.assign(call, {
    usage: result.usage,
    status: result.status,
    reason: result.reason,
    duration: Date.now() - started,
  })
  await writeFile(file(`${action}-${id}.json`), JSON.stringify(call))
  console.log(
    JSON.stringify({
      agentId,
      status: call.status,
      reason: call.reason,
      usage: call.usage,
      session: !!call.native?.threadId,
      duration: call.duration,
    })
  )
  if (result.status !== 'succeeded') process.exitCode = 1
  else
    await writeFile(file(`${node.id}.json`), JSON.stringify({ files: result.nativeFiles }), {
      flag: repair ? 'w' : 'wx',
    })
}
