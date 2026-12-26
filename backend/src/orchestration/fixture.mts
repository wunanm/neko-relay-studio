import { tcpPort } from '../tcpPort.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRelayServer } from '../server.mjs'

export async function fixture(
  t: { after: (cleanup: () => Promise<void>) => unknown },
  resources?: import('../server.mjs').OrchestrationOptions['resources'] | null,
  options = {},
  env = {}
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-api-'))
  const start = () =>
    createRelayServer({
      port: 0,
      env,
      dataFile: path.join(root, 'tasks.json'),
      projectRoot: root,
      orchestration: {
        ...options,
        resources: resources ?? undefined,
        connections: () => [{ connectionId: 'local', credentialRef: 'private' }],
      },
    })
  let server = await start()
  t.after(async () => {
    await server.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  async function request(route: string, body?: object, status = 200) {
    const url = `http://127.0.0.1:${tcpPort(server)}/api/${route}`
    const response = await fetch(
      url,
      body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    )
    const data = await response.json()
    assert.equal(response.status, status, JSON.stringify(data))
    return data
  }
  return {
    request,
    desktopProject: (args: Parameters<typeof server.desktopProject>[0]) => server.desktopProject(args),
    input: { workspacePath: root, title: '任务', command: '检查项目', mode: 'custom', idempotencyKey: 'new' },
    restart: async () => {
      await server.shutdown()
      server = await start()
    },
  }
}

export const tasks = 'orchestration/tasks'
export async function waitFor(
  request: Awaited<ReturnType<typeof fixture>>['request'],
  route: string,
  status: string,
  timeoutMs = 6000,
  pollMs = 15
) {
  const deadline = Date.now() + timeoutMs
  let task: Awaited<ReturnType<typeof request>>
  do {
    ;({ task } = await request(route))
    if (task.orchestration.status === status) return task
    if (['blocked', 'failed', 'cancelled'].includes(task.orchestration.status)) break
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  } while (Date.now() < deadline)
  assert.fail(
    'Expected ' +
      status +
      ', got ' +
      task.orchestration.status +
      ' ' +
      (task.orchestration.blockedReason ??
        task.orchestration.failureReason ??
        task.orchestration.testResult?.detail ??
        '')
  )
}
