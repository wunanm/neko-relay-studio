import { tcpPort } from './tcpPort.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createRelayServer } from './server.mjs'
import { commitBatch, fingerprint } from './workspaceFiles.mjs'
import { createHash } from 'node:crypto'

const root = await mkdtemp(path.join(os.tmpdir(), 'relay-regression-'))
const dataFile = path.join(root, 'archive', 'tasks.json')
const target = path.join(root, 'main.mjs')
const original = JSON.stringify([
  {
    id: 'old',
    stage: 'GPT_WORKING',
    updatedAt: new Date().toISOString(),
    workspacePath: root,
    title: 'interrupted',
    codexRunning: true,
    timeline: [],
    reviewChecklist: [],
    artifacts: [],
  },
])
await mkdir(path.dirname(dataFile))
await writeFile(dataFile, original)
await writeFile(target, 'other')
let invocations = 0
const config = {
  port: 0,
  projectRoot: root,
  dataFile,
  env: {},
  orchestration: {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        run: async () => {
          invocations++
          throw Error('unexpected dispatch')
        },
      },
    ],
  },
}
try {
  for (let run = 0; run < 2; run++) {
    const server = await createRelayServer(config)
    try {
      const base = `http://127.0.0.1:${tcpPort(server)}/api/tasks/old`
      for (const action of [
        '',
        '/gpt-apply',
        '/lanes/1/adopt',
        '/review',
        '/fanout',
        '/cancel',
        '/retry',
        '/neko-complete',
      ]) {
        const res = await fetch(base + action, {
          method: action ? 'POST' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rawResponse: '<<<FILE: main.mjs>>>\nedit\n<<<END_FILE>>>' }),
        })
        assert.equal(res.status, 409, action)
        assert.equal((await res.json()).code, 'LEGACY_READ_ONLY')
      }
    } finally {
      await server.shutdown()
    }
    assert.equal(invocations, 0)
    assert.equal(await readFile(dataFile, 'utf8'), original)
    assert.equal(await readFile(target, 'utf8'), 'other')
  }
  const tx: Parameters<typeof commitBatch>[2] = []
  const hash = createHash('sha256').update('edit').digest('hex')
  await commitBatch(root, [{ path: 'main.mjs', old: await fingerprint(target), hash, content: 'edit' }], tx)
  await tx[0].rollback()
  assert.equal(await readFile(target, 'utf8'), 'other')
  console.log(
    'PASS interrupted archive isolation, blocked writes, late callbacks and file transaction rollback'
  )
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
