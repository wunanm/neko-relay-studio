import { tcpPort } from './tcpPort.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRelayServer } from './server.mts'

const root = await mkdtemp(path.join(os.tmpdir(), 'neko-ext-'))
const dataFile = path.join(root, 'tasks.json')
const start = () => createRelayServer({ port: 0, projectRoot: root, dataFile })
let server: Awaited<ReturnType<typeof start>> | undefined
const id = 'task-overview',
  permission = 'tasks.count'
async function call(body?: unknown, status = 200, headers = {}) {
  assert(server)
  const response = await fetch(
    `http://127.0.0.1:${tcpPort(server)}/api/extensions`,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ id, ...body }),
        }
      : {}
  )
  const value = await response.json()
  assert.equal(response.status, status, JSON.stringify(value))
  return value
}
const run = { op: 'run', action: 'summary' }
const grant = { op: 'grant', permission }
try {
  await writeFile(
    dataFile,
    JSON.stringify(
      ['GPT_WORKING', 'FAILED', 'IN_REVIEW', 'APPROVED'].map((stage, i) => ({
        id: `t${i}`,
        stage,
        updatedAt: new Date().toISOString(),
        title: 'private',
        workspacePath: root,
        timeline: [],
        reviewChecklist: [],
        artifacts: [],
      }))
    )
  )
  server = await start()
  assert.equal((await call())[0].enabled, false)
  await call(run, 403)
  await call(grant, 403)
  await call({ op: 'enable', id: '__proto__' }, 404)
  await call({ op: 'enable', grants: [permission] }, 400)
  await call({ op: 'enable' }, 415, { 'Content-Type': 'text/plain' })
  await call({ op: 'enable' }, 403, { origin: 'https://example.org' })
  await call({ op: 'enable' })
  await call(run, 403)
  await call({ ...grant, permission: 'tasks.write' }, 400)
  await call({ ...run, action: 'delete' }, 404)
  await Promise.all([call(grant), call(grant)])
  assert.deepEqual((await call())[0].grants, [permission])
  server.close()
  server = await start()
  assert.deepEqual(await call(run), { total: 4, running: 1, waiting: 1, failed: 1 })
  await call({ op: 'revoke', permission })
  await call(run, 403)
  await call(grant)
  await call({ op: 'disable' })
  assert.deepEqual((await call({ op: 'enable' }))[0].grants, [])
  await call(run, 403)
  await writeFile(`${dataFile}.extensions.json`, '{')
  await call(run, 503)
  await call(grant, 503)
  console.log('PASS extension permissions, isolation, restart and invalid settings')
} finally {
  server?.close()
  await rm(root, { recursive: true, force: true })
}
