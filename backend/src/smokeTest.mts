import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { archiveFixture } from './archiveFixture.mts'
import { getBridgeHealth } from './bridges.mts'
import { errorInfo } from './errorInfo.mts'
import { required } from './required.mts'
import { createRelayServer } from './server.mts'

let assertions = 0

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`断言失败：${message}`)
  }

  assertions += 1
}

function equal(actual: unknown, expected: unknown, message: string) {
  assert(
    Object.is(actual, expected),
    `${message}\n期望 ${JSON.stringify(expected)}\n实际 ${JSON.stringify(actual)}`
  )
}

async function exists(filePath: string) {
  try {
    await access(filePath)
    return true
  } catch (error) {
    if (errorInfo(error).code === 'ENOENT') {
      return false
    }

    throw error
  }
}

function pass(message: string) {
  console.log(`  ✓ ${message}`)
}

async function run() {
  const startedAt = Date.now()

  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'neko-gpt-relay-smoke-'))

  const dataFile = path.join(temporaryRoot, 'isolated-data', 'tasks.json')

  const projectRoot = path.join(temporaryRoot, 'bootstrap-project')

  let server: Awaited<ReturnType<typeof createRelayServer>> | undefined
  let baseUrl: string

  async function request(
    method: string,
    route: string,
    body?: { workspacePath: string; title: string },
    expectedStatus = 200
  ) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    })

    const text = await response.text()
    let data: {
      ok?: boolean
      service?: string
      version?: string
      bridges?: {
        neko: { connected: boolean; mode: string }
        gpt: { platform: string; clipboardSupported: boolean }
      }
      tasks?: { id: string; stage: string; legacyArchive?: boolean }[]
      code?: string
    } = {}

    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`${method} ${route} 返回非 JSON 响应：${text.slice(0, 500)}`)
      }
    }

    assert(
      response.status === expectedStatus,
      `${method} ${route} 应返回 ${expectedStatus}，` + `实际 ${response.status}\n${text.slice(0, 1000)}`
    )

    equal(response.headers.get('access-control-allow-origin'), null, `${method} ${route} CORS Origin`)

    equal(
      response.headers.get('access-control-allow-methods'),
      'GET, POST, PATCH, DELETE, OPTIONS',
      `${method} ${route} CORS Methods`
    )

    equal(
      response.headers.get('access-control-allow-headers'),
      'Content-Type',
      `${method} ${route} CORS Headers`
    )

    return data
  }

  async function start() {
    server = await createRelayServer({
      port: 0,
      host: '127.0.0.1',
      projectRoot,
      dataFile,
      env: {},
    })

    const address = server.address()

    assert(address && typeof address === 'object' && address.port > 0, '临时服务器应成功绑定随机端口')

    baseUrl = `http://127.0.0.1:${address.port}`
  }

  try {
    console.log('')
    console.log('🐾 Neko × GPT Relay Studio · Backend Smoke Test')
    console.log('--------------------------------------------------')

    await mkdir(projectRoot, { recursive: true })
    await start()

    const health = await request('GET', '/api/health')

    equal(health.ok, true, '健康检查应成功')
    equal(health.service, 'neko-gpt-relay-backend', '服务标识应符合契约')
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    equal(health.version, manifest.version, '版本应符合后端包契约')
    equal(required(health.bridges, 'health.bridges').neko.connected, false, '隔离测试禁用真实 RPC')
    equal(
      required(health.bridges, 'health.bridges').neko.mode,
      'workspace-contract',
      '未配置 RPC 时应使用工作区契约'
    )
    equal(required(health.bridges, 'health.bridges').gpt.platform, process.platform, '应正确报告当前操作系统')
    equal(
      required(health.bridges, 'health.bridges').gpt.clipboardSupported,
      process.platform === 'win32',
      '应正确报告剪贴板支持状态'
    )

    const mockedBridge = getBridgeHealth({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'smoke-test-placeholder',
    })

    equal(mockedBridge.neko.connected, true, 'RPC 环境变量识别')
    equal(mockedBridge.neko.mode, 'antigravity-http-rpc', 'RPC 模式识别')

    assert(!JSON.stringify(mockedBridge).includes('smoke-test-placeholder'), '健康检查不得泄露 CSRF Token')

    pass('健康检查与桥接环境识别')

    await request('OPTIONS', '/api/tasks', undefined, 204)
    await request('GET', '/api/not-found', undefined, 404)

    pass('CORS 预检与错误响应')

    const initial = await request('GET', '/api/tasks')

    assert(Array.isArray(initial.tasks), 'tasks 应为数组')

    equal(initial.tasks.length, 0, '空库不自动创建旧版任务')
    equal(await exists(dataFile), false, '只读服务不应写入 tasks.json')
    await required(server, 'server').shutdown()
    const older = archiveFixture(projectRoot)
    const newer = { ...older, id: 'other', updatedAt: '2099-01-01T00:00:00Z' }
    const original = JSON.stringify([older, newer])
    await mkdir(path.dirname(dataFile), { recursive: true })
    await writeFile(dataFile, original)
    await start()
    const restored = await request('GET', '/api/tasks')
    equal(required(restored.tasks, 'restored.tasks').length, 2, '旧记录均可读取')
    equal(required(restored.tasks, 'restored.tasks')[0].id, newer.id, '旧记录按更新时间倒序')
    equal(required(restored.tasks, 'restored.tasks')[1].stage, older.stage, '重启不推进旧记录')
    assert(
      required(restored.tasks, 'restored.tasks').every((task) => task.legacyArchive),
      '历史任务均标记只读'
    )
    const denied = await request('POST', '/api/tasks', { workspacePath: projectRoot, title: 'old' }, 409)
    equal(denied.code, 'LEGACY_READ_ONLY', '旧版创建入口关闭')
    equal(await readFile(dataFile, 'utf8'), original, '不重写旧数据')
    pass('空库、历史只读、任务倒序与重启恢复')
  } finally {
    if (server) {
      await server.shutdown()
    }

    await rm(temporaryRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    })
  }

  assert(!(await exists(temporaryRoot)), '测试临时目录应清理完成')

  const duration = Date.now() - startedAt

  console.log('--------------------------------------------------')
  console.log(`[SMOKE TEST PASSED] ${assertions} assertions · ${duration} ms`)
  console.log('✓ 临时服务器已关闭，测试工作区已清理。')
  console.log('✓ 正式 data/tasks.json 未被修改。')
  console.log('✓ 未调用真实 Antigravity RPC、剪贴板或 Codex 客户端。')
  console.log('')
}

run().catch((error) => {
  console.error('')
  console.error('[SMOKE TEST FAILED]')
  console.error(error.stack || error.message || error)
  process.exitCode = 1
})
