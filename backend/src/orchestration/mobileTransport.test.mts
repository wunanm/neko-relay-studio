import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { phoneRequests } from '../../../frontend/src/phone/phoneStream.ts'
import { phoneServer } from './remoteServer.mts'
import type { Link } from './remoteSession.mts'

async function dispatch(url: string, type: string, approve = true, origin = 'https://paired') {
  const link = { host: 'paired', url: 'https://paired' } as Link
  const req = Object.assign(Readable.from([Buffer.from('{}')]), {
    method: 'POST',
    url,
    headers: { host: link.host, origin, 'content-type': type },
  }) as unknown as IncomingMessage
  let status = 0,
    timeout = 20000,
    checked = 0,
    timeoutAtAction = 0
  const response = {
    writeHead(code: number) {
      status = code
    },
    setTimeout(ms: number) {
      timeout = ms
    },
    end() {},
  } as unknown as ServerResponse
  const auth = {
    authenticate: () => ({
      d: { rights: { approve } },
      check() {
        checked++
      },
    }),
  } as unknown as Parameters<typeof phoneServer>[1]
  const server = phoneServer(
    {
      active: () => link,
      remove() {},
      expire() {},
      closed: () => false,
      async perform() {
        timeoutAtAction = timeout
        return {}
      },
    },
    auth
  )
  await server.serve(link, req, response)
  return { status, timeoutAtAction, checked }
}

test('mobile JSON accepts UTF-8 with casing and whitespace, but still rejects unsupported bodies and origins', async () => {
  for (const type of [
    'application/json; charset=utf-8',
    'Application/JSON ; Charset = "UTF-8"',
    'application/json',
  ])
    assert.equal((await dispatch('/sync', type)).status, 200, type)
  for (const type of [
    'text/plain',
    'application/jsonp',
    'application/json; charset=gbk',
    'application/json; charset=utf-8; charset=utf-16',
  ])
    assert.equal((await dispatch('/sync', type)).status, 415, type)
  assert.equal((await dispatch('/approve', 'application/json', true, 'https://other')).status, 403)
})

test('only a paired approver gets a bounded extended idle timeout during approval', async () => {
  const regular = await dispatch('/amend', 'application/json')
  assert.equal(regular.timeoutAtAction, 20000)
  const denied = await dispatch('/approve', 'application/json', false)
  assert.equal(denied.timeoutAtAction, 20000)
  const ok = await dispatch('/approve', 'application/json')
  assert.equal(ok.status, 200)
  assert.equal(ok.checked, 1)
  assert.ok(ok.timeoutAtAction > 20000 && ok.timeoutAtAction <= 180000)
})

test('a slow phone approval survives ordinary deadlines and expires once without replay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  const requests = phoneRequests(
    (url, options) =>
      new Promise((_resolve, reject) => {
        calls.push(url)
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      })
  )
  const sync = assert.rejects(requests.send('/sync', {}, 'one'), { name: 'AbortError' })
  let settled = false
  const approval = assert.rejects(
    requests.send('/approve', {}, 'one').finally(() => {
      settled = true
    }),
    { name: 'AbortError' }
  )
  t.mock.timers.tick(25000)
  await sync
  assert.equal(settled, false)
  t.mock.timers.tick(180000)
  await approval
  assert.equal(settled, true)
  assert.deepEqual(calls, ['/sync', '/approve'])
})
