import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createSkills } from './skills.mts'

const root = await mkdtemp(path.join(os.tmpdir(), 'neko-skills-'))
const task = (id: string) => ({ workspacePath: path.join(root, id) })
const store = { dataFile: path.join(root, 'tasks.json'), get: task }
const source = '---\nname: 写作\ndescription: 风格\n---\n只使用短句。'
let db = createSkills(store)
const send = (op: string, data = {}) => db.manage({ op, ...data })
const local = { source, scope: 'project', taskId: 'A', models: ['claude'] }
try {
  for (const invalid of ['', `# test\nsk-${'x'.repeat(24)}`, '---\nname: test\n', 'x'.repeat(17000), '\0']) {
    await assert.rejects(send('preview', { source: invalid }), { status: 400 })
  }
  const preview = await send('preview', { source: `${source} scripts/example.py` })
  assert(!Array.isArray(preview))
  assert.equal(preview.warnings.length, 1)
  const list = await send('list')
  assert(Array.isArray(list))
  assert.equal(list.length, 0)
  for (const invalid of [{ models: [] }, { models: ['wrong'] }, { scope: '' }, { taskId: null }])
    await assert.rejects(send('import', { ...local, ...invalid }), { status: 400 })
  const items = await send('import', { ...local, enabled: true })
  assert(Array.isArray(items))
  const [{ id, enabled }] = items
  assert.equal(enabled, false)
  await assert.rejects(send('import', local), { status: 400 })
  await send('enable', { id })
  db = createSkills(store)
  const get = (model: string, project = 'A') => db.resolve(task(project), model)
  assert.match((await get('neko:claude-opus')).text, /只使用短句/)
  assert.equal((await get('neko:claude-opus', 'B')).text, '')
  for (const model of ['neko', 'neko:gemini', 'gpt-6', 'dsh', 'kimi', 'acp'])
    assert.equal((await get(model)).text, '')
  await send('configure', { id, scope: 'global', models: ['neko', 'gpt', 'kimi', 'acp', 'dsh'] })
  assert.equal((await get('kimi')).text, '')
  await send('enable', { id })
  for (const model of ['neko', 'neko:gemini', 'gpt-6', 'dsh', 'kimi', 'acp'])
    assert.deepEqual((await get(model, 'B')).names, ['写作'])
  assert.equal((await get('neko:claude-opus')).text, '')
  await send('disable', { id })
  assert.equal((await get('dsh')).text, '')
  await send('remove', { id })
  assert.deepEqual(await send('list'), [])
  await writeFile(db.file, '{')
  await assert.rejects(get('dsh'), { status: 503 })
  console.log('PASS local skill preview, consent, persistence, project isolation and model selection')
} finally {
  await rm(root, { recursive: true, force: true })
}
