import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ProtocolClient,
  commandNames,
  decodeRequest,
  parseRequest,
  parseResponse,
  routeName,
  routes,
  type RouteName,
  type RequestOf,
  type ResponseOf,
} from '../../../packages/protocol/index.mts'
import { hash } from './taskDefinition.mts'
import { guardedRoutes } from './routes/index.mts'

const base = '/api/orchestration'
const channel = `${base}/channels/ch-1`
const task = `${base}/tasks/core-1`
const variants: Partial<Record<RouteName, unknown>> = {
  libraryInspect: { op: 'inspect' },
  libraryUpdate: { op: 'update' },
  libraryDelete: { op: 'delete' },
  skillPreview: { op: 'preview' },
  overview: { op: 'run' },
  uiWrite: { value: {} },
  draft: { action: 'draft' },
  saveDraft: { action: 'draft', value: null },
  send: { incremental: true },
  taskDirectory: { taskDirectory: true },
}
test('RPC / every route resolves on the same wire path with its own request and response schema', () => {
  for (const name of Object.keys(routes) as RouteName[]) {
    const { method, path, request, response } = routes[name]
    assert.equal(typeof request.parse, 'function')
    assert.equal(typeof response.parse, 'function')
    if (name !== 'libraryUpload')
      assert.equal(routeName(method, path.replace(/:\w+/g, '1'), variants[name]), name)
    assert(!response.safeParse(null).success, name)
  }
  for (const name of commandNames) {
    assert.throws(() => parseRequest(name, { idempotencyKey: '' }), {
      status: 400,
      code: 'MISSING_IDEMPOTENCY_KEY',
    })
  }
  assert.equal(routeName('GET', `${channel}/room/trailing`), undefined)
  assert.equal(routeName('POST', `${task}/unknown`), undefined)
  assert.equal(routeName('POST', '/api/__proto__'), undefined)
})

test('RPC / consent retains the original object and digest, including extension fields and legacy ordering', async () => {
  const original = {
    feature: { version: 4 },
    idempotencyKey: 'approve-1',
    decision: 'approve',
    gate: 'plan',
    planHash: 'h',
    planVersion: 1,
  }
  const raw = JSON.stringify(original)
  const decoded = decodeRequest('POST', `${task}/approval`, original)
  const body = decoded.read('approval')
  assert.strictEqual(body, original)
  assert.equal(JSON.stringify(body), raw)
  assert.equal(
    hash(body),
    hash({
      planVersion: 1,
      planHash: 'h',
      gate: 'plan',
      decision: 'approve',
      idempotencyKey: 'approve-1',
      feature: { version: 4 },
    })
  )
  assert.notEqual(hash(body), hash({ ...body, feature: { version: 5 } }))
  assert.throws(() => decoded.read('cancel'), { code: 'INVALID_REQUEST' })
  let writes = 0
  const run = guardedRoutes((request) => {
    assert.strictEqual(request.read('approval'), original)
    writes++
    return { status: 200, body: { task: { id: 'incomplete' } } }
  })
  await assert.rejects(run('POST', `${task}/approval`, original), { code: 'INVALID_RESPONSE', status: 502 })
  assert.equal(writes, 1)
})

test('RPC / typed client encodes route segments and query values once, validates both ends and never retries writes', async () => {
  const requests: string[] = []
  const client = new ProtocolClient(async (path, init) => {
    requests.push(path)
    if (init.method === 'GET') return { path: '文 件.ts', content: 'ok' }
    if (path.endsWith('/room')) return { accepted: 'unconfirmed', secret: 'private-result' }
    throw Error('connection lost')
  })
  const result = await client.call('file', {
    params: { id: 'a b' },
    body: { path: '文 件.ts', laneId: 'a+b' },
  })
  const content: string = result.content
  assert.equal(content, 'ok')
  assert.equal(requests[0], '/api/tasks/a%20b/file?path=%E6%96%87+%E4%BB%B6.ts&laneId=a%2Bb')
  for (const id of ['', '..', 'a/b', 'a\\b', 'a?b', '#fragment']) {
    await assert.rejects(client.call('task', { params: { id } }), { code: 'INVALID_PATH' })
  }
  await assert.rejects(client.call('message', { params: { id: 'ch-1' }, body: { incremental: true } }), {
    code: 'INVALID_REQUEST',
  })
  await assert.rejects(
    client.call('saveChannel', { body: { action: 'create', kind: 'group', members: [], title: 'invalid' } }),
    { code: 'INVALID_CHANNEL' }
  )
  assert.equal(requests.length, 1)
  const body: RequestOf<'send'> = { key: 'once', incremental: true, message: 'hello' }
  await assert.rejects(
    client.call('send', { params: { id: 'ch-1' }, body }),
    (e: unknown) =>
      e instanceof Error && e.message.includes('不会自动重发') && !e.message.includes('private-result')
  )
  assert.equal(requests.length, 2)
  await assert.rejects(
    client.call('cancel', { params: { id: 'core-1' }, body: { idempotencyKey: 'one' } }),
    /connection lost/
  )
  assert.equal(requests.length, 3)
})
test('RPC / separate draft acknowledgement and read, old terminal records stay read-only, never infer usage', () => {
  const draft = { action: 'draft', thread: '' }
  const write = decodeRequest('POST', `${channel}/preferences`, { ...draft, value: null })
  assert.equal(write.name, 'saveDraft')
  assert.deepEqual(write.check({ saved: true }), { saved: true })
  assert.throws(() => write.check({ draft: null }), { code: 'INVALID_RESPONSE' })
  const read = decodeRequest('POST', `${channel}/preferences`, draft)
  assert.equal(read.name, 'draft')
  assert.deepEqual(read.check({ draft: null }), { draft: null })
  assert.throws(() => read.check({ saved: true }), { code: 'INVALID_RESPONSE' })
  const archived = {
    task: {
      id: 'old',
      updatedAt: '2022',
      title: 'old',
      orchestration: { status: 'completed', events: [], invocations: [] },
    },
  }
  assert.strictEqual(parseResponse('task', archived), archived)
  for (const name of commandNames)
    assert.throws(() => parseResponse(name, archived), { code: 'INVALID_RESPONSE' })
  const unknown = {
    invocationId: 'one',
    agentId: 'a',
    modelId: 'm',
    providerId: 'p',
    phase: 'unknown',
    inputTokens: null,
    outputTokens: null,
    estimatedCny: null,
    billedCny: null,
  }
  const receipt: ResponseOf<'ledger'> = parseResponse('ledger', { ledger: [unknown] })
  assert.equal(receipt.ledger[0].inputTokens, null)
  assert.equal(receipt.ledger[0].billedCny, null)
  assert.throws(() => parseResponse('ledger', { ledger: [{ ...unknown, billedCny: '0' }] }), {
    code: 'INVALID_RESPONSE',
  })
})

test('RPC / preserve exact decimal receipts and let project validation identify invalid targets first', () => {
  const receipt = {
    idempotencyKey: 'reconcile-1',
    invocationId: 'inv-1',
    reference: 'receipt.1',
    outcome: 'executed',
    confirmed: true,
  }
  for (const billedCny of ['0.000001', 0.023, null]) {
    assert.equal(parseRequest('reconcile', { ...receipt, billedCny }).billedCny, billedCny)
  }
  assert.throws(() => parseRequest('reconcile', { ...receipt, billedCny: { value: 2 } }))
  const body = { idempotencyKey: 'test-1', title: 'review', command: 'inspect', mode: 'smart', team: {} }
  assert.deepEqual(parseRequest('create', body), body)
  assert.throws(() => parseRequest('create', { ...body, team: { parallelism: 'two' } }))
})
