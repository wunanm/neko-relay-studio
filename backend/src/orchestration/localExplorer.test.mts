import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tryServeFrontendStatic } from '../localExplorer.mts'
import { tcpPort } from '../tcpPort.mts'

test('static serving keeps SPA routes inside the actual dist tree', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-web-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dist = path.join(root, 'frontend/dist'),
    outside = path.join(root, 'frontend/dist-private')
  await mkdir(dist, { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(dist, 'index.html'), 'allowed')
  await writeFile(path.join(outside, 'item.js'), 'private')
  await symlink(outside, path.join(dist, 'other'), process.platform === 'win32' ? 'junction' : 'dir')
  const server = createServer(async (req, res) => {
    const requested = req.url?.slice(1) ?? ''
    if (!(await tryServeFrontendStatic(root, decodeURIComponent(requested), res))) {
      res.writeHead(404)
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const load = (url: string) => fetch(`http://127.0.0.1:${tcpPort(server)}/${url}`)
  assert.equal(await (await load('index.html')).text(), 'allowed')
  assert.equal(await (await load('workspace/active')).text(), 'allowed')
  for (const value of [
    'missing.js',
    'other/item.js',
    '..%2Fdist-private%2Fitem.js',
    'other%5Citem.js',
    'index.html%3Aprivate',
  ]) {
    const result = await load(value)
    assert.equal(result.status, 404)
    assert.equal(await result.text(), '')
  }
})
