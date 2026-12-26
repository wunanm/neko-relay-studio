import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks } from './fixture.mjs'

test('离线 BGE 跨措辞检索、持久化、隔离、更新与清除', async (t) => {
  const { request, input, restart } = await fixture(t, null)
  const workspacePath = input.workspacePath
  const memory = (body: object) => request('orchestration/memory', { workspacePath, ...body })
  const query = '用户忘了口令时如何重新登录'
  const search = (version: number, root = workspacePath, q = query) =>
    request('orchestration/memory/search', { workspacePath: root, version, query: q })
  const settings = async (action: string) =>
    request('orchestration/experience', {
      action,
      confirmed: true,
      expectedRevision: (await request('orchestration/experience')).revision,
    })
  const notes = [
    '账户密码重置与身份验证',
    '打包前检查版本号',
    '数据每晚做一次备份',
    '适配窄屏布局，确保内容不溢出',
    '高对比度主题',
    '合并请求需要两人审核',
    '优先使用系统字体',
    '日志保留七天',
    '图片压缩后再上传',
  ]
  const ids: string[] = []
  for (const [version, text] of notes.entries()) {
    const book = await memory({ action: 'save', version, text })
    ids.push(book.notes[0].id)
  }
  const initial = await search(9)
  assert.equal(initial.status, 'ready')
  assert.equal(initial.indexed, 9)
  assert.equal(initial.matches[0]?.id, ids[0])
  assert.equal(initial.reused, 0)
  assert.doesNotMatch(JSON.stringify(initial), /账户|登录|vector/)
  await restart()
  assert.equal((await search(9)).reused, 9)
  const other = path.join(workspacePath, 'other')
  await mkdir(other)
  assert.deepEqual((await search(0, other)).matches, [])
  await request(tasks, { ...input, mode: 'single', singleAgent: 'x', memory: { ids, version: 9 } }, 400)
  await memory({ action: 'save', version: 9, id: ids[0], text: '终端使用深色背景' })
  assert.equal((await search(9)).status, 'stale')
  const changed = await search(10)
  assert.equal(changed.reused, 8)
  assert.ok(!changed.matches.some((m: { id: string }) => m.id === ids[0]))
  await memory({ action: 'forget', version: 10, id: ids[0] })
  assert.equal((await search(11)).indexed, 8)
  await settings('disable')
  assert.equal((await search(11)).status, 'paused')
  await settings('enable')
  await settings('reset')
  assert.equal((await search(11)).reused, 0)
})
