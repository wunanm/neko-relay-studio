import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { codexStream } from './drivers/codex/stream.mts'
import { nativeConsole } from './nativeConsole.mts'

// Only a memory transport. Each case emits the same repair between two tests.
for (const example of [
  'normal',
  'late',
  'turn items',
  'page',
  'history',
  'disconnect',
  'unknown',
  'cancel',
  'foreign',
  'duplicate',
  'declined',
]) {
  test(`native command receipts / ${example}`, { timeout: 10000 }, async (t) => {
    const threadId = 'active-thread',
      turnId = 'active-turn'
    const request: string[] = [],
      rows: { channel: string; text: string }[] = [],
      events: object[] = []
    const controller = new AbortController()
    const spawn = t.mock.method(childProcess, 'spawn', () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill: () => true,
      })
      const send = (...frames: object[]) =>
        child.stdout.write(frames.map((f) => `${JSON.stringify(f)}\n`).join(''))
      const notify = (method: string, item: object) => ({ method, params: { threadId, turnId, item } })
      const fix = {
        type: 'commandExecution',
        id: 'fix',
        command: 'node fix.mjs',
        status: 'completed',
        exitCode: 0,
      }
      const before = { ...fix, id: 'fail', command: 'node value.test.mjs', status: 'failed', exitCode: 1 }
      const after = { ...before, id: 'pass', status: 'completed', exitCode: 0 }
      const start = (item: object) =>
        notify('item/started', { ...item, status: 'inProgress', exitCode: null })
      const done = (item: object) => notify('item/completed', item)
      const turn = {
        id: turnId,
        status: 'completed',
        items: example === 'turn items' ? [before, fix, after] : [],
      }
      function sendTurn(id: number) {
        const packets = [
          { id, result: { turn: { id: turnId } } },
          start(before),
          done(before),
          start(fix),
          ...(['normal', 'duplicate'].includes(example) ? [done(fix)] : []),
          start(after),
          done(after),
          ...(example === 'duplicate' ? [done(fix), done(after)] : []),
          ...(example === 'foreign'
            ? [
                { method: 'item/completed', params: { threadId: 'else', turnId, item: fix } },
                { method: 'item/completed', params: { threadId, turnId: 'else', item: fix } },
              ]
            : []),
          done({ type: 'agentMessage', id: 'message', text: 'reply' }),
          { method: 'turn/completed', params: { threadId, turn } },
          ...(example === 'late'
            ? [
                {
                  method: 'item/commandExecution/outputDelta',
                  params: { threadId, turnId, itemId: fix.id, delta: '# pass 1\n' },
                },
                done({ ...fix, aggregatedOutput: '# pass 1\n' }),
                done(fix),
              ]
            : []),
        ]
        queueMicrotask(() => send(...packets))
      }
      child.stdin.on('data', (raw) => {
        const { id, method, params } = JSON.parse(raw.toString())
        request.push(method)
        const reply = (result: object) => queueMicrotask(() => send({ id, result }))
        if (method === 'initialize') reply({})
        if (method === 'thread/start') reply({ thread: { id: threadId } })
        if (method === 'turn/start') sendTurn(id)
        if (method === 'thread/items/list') {
          assert.equal(params.turnId, turnId)
          assert.equal(params.threadId, threadId)
          if (example === 'history')
            queueMicrotask(() => send({ id, error: { code: -32601, message: 'unsupported' } }))
          else if (example === 'disconnect') queueMicrotask(() => child.emit('close', 0))
          else if (example === 'cancel') queueMicrotask(() => controller.abort())
          else if (example === 'declined')
            reply({ data: [{ turnId, item: { ...fix, status: 'declined', exitCode: null } }] })
          else if (example === 'page')
            reply({
              data: [
                { turnId, item: after },
                { turnId, item: fix },
              ],
            })
          else
            reply({
              data: [
                { turnId: 'foreign', item: fix },
                { turnId, item: { ...fix, command: 'wrong' } },
                { turnId, item: { ...fix, status: 'inProgress' } },
                { turnId, item: { ...fix, id: 'other' } },
              ],
            })
        }
        if (method === 'thread/read') {
          assert.equal(params.threadId, threadId)
          assert.equal(params.includeTurns, true)
          reply({ thread: { id: threadId, turns: [{ ...turn, items: [before, fix, after] }] } })
        }
      })
      child.stdin.on('finish', () => setImmediate(() => child.emit('exit', 0)))
      return child
    })
    const oldPath = process.env.PATH
    process.env.PATH = ''
    syncBuiltinESMExports()
    try {
      const output = nativeConsole({ root: process.cwd(), emit: (r) => rows.push(r) })
      const answer = await codexStream({
        workspacePath: process.cwd(),
        model: 'stub',
        handoffPrompt: 'fixture',
        signal: controller.signal,
        native: {
          onThread() {},
          output,
          onEvent: (e) => events.push(e),
        },
      })
      output.close()
      assert.equal(answer?.rawResponse, 'reply')
      if (example === 'late')
        assert.equal(rows.filter((row) => row.channel === 'stdout' && row.text === '# pass 1').length, 1)
      assert.equal(answer?.turnId, turnId)
      assert.equal(request.filter((r) => r === 'turn/start').length, 1)
      assert(request.filter((r) => r === 'thread/items/list').length <= 1)
      if (['normal', 'turn items', 'duplicate'].includes(example))
        assert(!request.includes('thread/items/list'))
      const known = !['disconnect', 'cancel', 'unknown', 'foreign'].includes(example)
      const failed = example === 'declined'
      const exits = rows
        .filter((r) => r.channel === 'exit')
        .map((r) => r.text.split(' · ').slice(0, 2).join(' '))
      assert.deepEqual(exits, [
        '执行测试 失败',
        ...(known ? [failed ? '运行命令 失败' : '运行命令 完成'] : []),
        '执行测试 完成',
      ])
      assert.deepEqual(
        events.filter((e) => 'kind' in e && e.kind === 'command'),
        [
          { kind: 'command', status: 'running' },
          ...(known ? [{ kind: 'command', status: failed ? 'failed' : 'completed' }] : []),
        ]
      )
    } finally {
      if (oldPath === undefined) delete process.env.PATH
      else process.env.PATH = oldPath
      spawn.mock.restore()
      syncBuiltinESMExports()
    }
  })
}
