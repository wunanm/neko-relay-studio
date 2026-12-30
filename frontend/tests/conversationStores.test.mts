import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      'messageStreamStore',
      'channelSessionStore',
      'workbenchPaneStore',
      'composerDraftStore',
      'executionGraph',
    ]
      .map((name) => `export * from "./${name}"`)
      .join('\n'),
    resolveDir: fileURLToPath(new URL('../src/channels/', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
})
const {
  graphLayers,
  timeline,
  messageStreamStore,
  channelSessionStore,
  workbenchPaneStore,
  composerDraftStore,
  composerChange,
  leavesExecutionScope,
  draftRegistry,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

test('first and later tokens update only the addressed bubble, including two live calls', () => {
  const stream = messageStreamStore()
  const first = { key: 'a', phase: 'submitted', partial: '', started: 0, target: 'a' }
  const other = { ...first, key: 'b', target: 'b' }
  const ask = { id: 'q', text: 'goal', sender: 'user', kind: 'ask' }
  const room = { channel: { id: 'team' }, messages: [ask], receipts: [], activity: [first, other] }
  stream.accept(room)
  const snapshot = stream.read()
  let roomChanges = 0
  stream.subscribe(() => roomChanges++)
  const trace: string[] = []
  const chunks = stream.streamingChunks
  const stop = chunks.subscribe('a', () => trace.push(`a:${chunks.read('a')}`))
  chunks.subscribe('b', () => trace.push(`b:${chunks.read('b')}`))
  for (const partial of ['内', '内容', '内容', '内容补全']) {
    stream.accept({ ...room, activity: [{ ...first, phase: 'streaming', partial }, other] })
    assert.equal(stream.read(), snapshot)
  }
  assert.deepEqual(trace, ['a:内', 'a:内容', 'a:内容补全'])
  assert.equal(roomChanges, 0)
  stream.accept({ ...room, activity: [{ ...first, partial: '内容补全', phase: 'stopping' }, other] })
  assert.equal(roomChanges, 1)
  assert.equal(stream.read().byId, snapshot.byId)
  stop()
  stream.accept({
    ...room,
    activity: [],
    messages: [
      ask,
      { id: 'r', text: 'ok', relay: { candidate: 'a' } },
      { id: 'end', quote: 'q', sender: 'user', kind: 'closed' },
    ],
  })
  assert.equal(roomChanges, 2)
  assert.equal(chunks.read('a'), '')
  assert.equal(trace.length, 3)
  assert.equal(stream.read().byId.get('q'), ask)
  assert.equal(stream.read().byId.get('r').text, 'ok')
  assert.equal(stream.read().results.get('a').candidate, 'a')
  assert.equal(stream.read().ended.get('q').id, 'end')
  stream.accept({ ...room, activity: [], messages: [{ ...ask, text: '', kind: 'withdrawn' }] })
  assert.equal(stream.read().byId.size, 1)
  assert.equal(stream.read().byId.get('q').text, '')
  assert.equal(stream.read().results.size, 0)
  assert.equal(stream.read().ended.size, 0)
})

test('pane width is independent from selection and diff targets cannot cross tasks', () => {
  const pane = workbenchPaneStore('one')
  let changes = 0,
    sizes = 0
  const off = pane.subscribe(() => changes++)
  pane.subscribeWidth(() => sizes++)
  pane.openDrawer('diff', 'a.ts', 'attempt1')
  assert.equal(pane.read().target?.attemptId, 'attempt1')
  assert.equal(pane.read().target?.path, 'a.ts')
  pane.resize(71)
  assert.equal(pane.readWidth(), 65)
  pane.resize(99)
  pane.resize(12)
  assert.equal(pane.readWidth(), 35)
  pane.resize(50.05)
  assert.equal(pane.readWidth(), 50.05)
  pane.resize(Number.NaN)
  assert.equal(pane.readWidth(), 50)
  assert.equal(sizes, 4)
  assert.equal(changes, 1)
  pane.pin('two')
  assert.equal(pane.read().target?.path, undefined)
  pane.openDrawer('terminal', 'x')
  assert.equal(pane.read().target?.path, undefined)
  off()
  pane.openDrawer()
  assert.equal(changes, 3)
  assert.equal(pane.read().drawer, undefined)
})
test('inspecting an earlier execution does not retarget a draft, even after opening its terminal', () => {
  const pane = workbenchPaneStore('draft')
  pane.openDrawer('diff', 'file.ts', undefined, 'earlier')
  assert.equal(pane.read().currentJob, 'draft')
  assert.equal(pane.read().previewJob, 'earlier')
  pane.navigate('terminal')
  assert.equal(pane.read().previewJob, 'earlier')
  assert.equal(pane.read().target, undefined)
  pane.navigate()
  assert.equal(pane.read().previewJob, undefined)
  assert.equal(pane.read().currentJob, 'draft')
  pane.openDrawer('diff', 'file.ts', undefined, 'earlier')
  pane.pin('next')
  assert.equal(pane.read().currentJob, 'next')
  assert.equal(pane.read().previewJob, undefined)
  assert.equal(pane.read().target, undefined)
})
test('reopening a file after browsing another reissues the target and retains no old attempt', () => {
  const pane = workbenchPaneStore('a', 100)
  assert.equal(pane.readWidth(), 65)
  pane.openDrawer('diff', 'f.ts', 'try1')
  const first = pane.read().target
  pane.openDrawer('diff', 'f.ts', 'try1')
  assert.notEqual(pane.read().target, first)
  pane.openDrawer('files', 'g.ts', 'try1')
  assert.equal(pane.read().target?.attemptId, undefined)
  assert.equal(pane.read().target?.path, 'g.ts')
  pane.openDrawer('relay')
  assert.equal(pane.read().target, undefined)
})
test('channel and thread drafts are scoped, transient routing never revives a one-time read', () => {
  const store = draftRegistry()
  const id = JSON.stringify(['a', 't'])
  const other = JSON.stringify(['a:t', ''])
  let count = 0
  const stop = store.subscribe(id, () => count++)
  store.publish(other, { text: 'local' })
  assert.equal(count, 0)
  store.publish(id, { text: 'ask' })
  assert.equal(count, 1)
  stop()
  store.publish(id)
  assert.equal(store.read(id).text, '')
  assert.equal(store.read(other).text, 'local')
  const composer = composerDraftStore()
  composer.commands.authorizeRead('scope')
  composer.commands.reduce('light')
  composer.commands.approve({ revision: 2 })
  composer.commands.pick(true)
  composer.revoke(false)
  assert.equal(composer.read().grant, undefined)
  assert.equal(composer.read().approval, undefined)
  assert.equal(composer.read().quick, 'light')
  composer.revoke(true)
  assert.equal(composer.read().quick, '')
  assert.equal(composerDraftStore().read().picker, false)
  const sessions = channelSessionStore('team')
  let changes = 0
  sessions.subscribe(() => changes++)
  sessions.select('team')
  sessions.list(() => [{ id: 'team', preferences: { history: true } }])
  assert.equal(changes, 1)
  assert.equal(sessions.read().stored[0].preferences.history, true)
  assert.equal(channelSessionStore('next').read().stored.length, 0)
})
test('timeline remains stable across updates, filters threads and ignores old jobs without anchors', () => {
  const messages = [
    { id: 'm1', at: '01' },
    { id: 'm2', at: '03' },
  ]
  const jobs = [
    { id: 'chat', createdAt: '02', updatedAt: '09', executionThread: '' },
    { id: 'thread', createdAt: '04', executionThread: 'm2' },
    { id: 'old', createdAt: '00' },
  ]
  assert.deepEqual(timeline(messages, jobs, ''), [
    { message: messages[0] },
    { task: jobs[0] },
    { message: messages[1] },
  ])
  assert.deepEqual(timeline([], jobs, 'm2'), [{ task: jobs[1] }])
})
test('delivery stays at the original task position and unanchored history stays readable', () => {
  const job = { id: 'one', createdAt: '02', status: 'completed', executionThread: '' }
  const reply = { id: 'r', at: '03' }
  const receipt = {
    id: 'delivery-one',
    sender: 'system',
    kind: 'delivery',
    delivery: { id: 'one', files: 1, title: 'task' },
    at: '04',
  }
  const visible = [reply, receipt]
  assert.deepEqual(timeline(visible, [job], ''), [{ task: job, delivery: receipt }, { message: reply }])
  for (const other of [
    { ...job, id: 'two' },
    { ...job, executionThread: null },
    { ...job, executionThread: 'topic' },
    { ...job, status: 'running' },
  ]) {
    assert.deepEqual(timeline(visible, [other], '').at(-1), { message: receipt })
  }
  assert.deepEqual(timeline([{ ...receipt, kind: 'withdrawn' }], [job], '').at(-1), {
    message: { ...receipt, kind: 'withdrawn' },
  })
})
test('the work graph groups parallel steps, preserves joins and tolerates incomplete archives', () => {
  const first = { id: 'a', dependsOn: [] },
    second = { id: 'b', dependsOn: [] },
    join = { id: 'result', dependsOn: ['a', 'b'] }
  assert.deepEqual(graphLayers([join, first, second]), [[first, second], [join]])
  assert.deepEqual(graphLayers([join]), [[join]])
})

test('a model change keeps the composer state, drops old grants and separates recipient removal', () => {
  const a = { id: 'one', key: 'original' },
    b = { id: 'two', key: 'other' }
  const changed = { ...a, key: 'new-model' }
  assert.equal(composerChange([a, b], [changed, b], [a.id]), 'model')
  assert.equal(composerChange([a, b], [a], [a.id]), 'same')
  assert.equal(composerChange([a, b], [a], [b.id]), 'removed')
  assert.equal(composerChange([a, b], [a], []), 'removed')
  const composer = composerDraftStore()
  const files = [{ uploadId: '1', name: 'guide.txt', text: 'draft' }]
  composer.commands.setExecuting(true)
  composer.uploads.setFiles(files)
  composer.commands.approve({ revision: 1 })
  composer.commands.authorizeRead('one')
  composer.revoke(true)
  assert.equal(composer.read().files, files)
  assert.equal(composer.read().executing, true)
  assert.equal(composer.read().grant, undefined)
  assert.equal(composer.read().approval, undefined)
})

test('switching to chat preserves a narrow workbench target and navigation reveals it again', () => {
  const pane = workbenchPaneStore('draft')
  pane.openDrawer('diff', 'a.ts', 'v2', 'earlier')
  const held = pane.read()
  pane.switchPanel('chat')
  assert.equal(pane.readPanel(), 'chat')
  assert.equal(pane.read(), held)
  pane.navigate('files', 'b.ts')
  assert.equal(pane.readPanel(), 'desk')
  assert.equal(pane.read().previewJob, 'earlier')
  assert.equal(pane.read().currentJob, 'draft')
})

test('initial project selection keeps the execution editor, replacing or clearing a binding exits it', () => {
  const empty = { modeScope: 'room/thread' }
  const bound = { ...empty, projectId: 'one' }
  assert.equal(leavesExecutionScope(empty, bound), false)
  assert.equal(leavesExecutionScope(bound, { ...bound }), false)
  assert.equal(leavesExecutionScope(bound, empty), true)
  assert.equal(leavesExecutionScope(bound, { ...bound, projectId: 'two' }), true)
  assert.equal(leavesExecutionScope(bound, { ...bound, modeScope: 'other/thread' }), true)
  assert.equal(leavesExecutionScope(empty, { ...bound, modeScope: 'room/other' }), true)
})
