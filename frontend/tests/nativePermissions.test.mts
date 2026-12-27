import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativePermissions } from '../src/components/nativePermissions.ts'

test('approval copy describes only the assigned writers and discloses ACP file limits', () => {
  const only = nativePermissions(['claude'], ['claude'], {})
  assert.match(only, /ACP.*仅.*文本.*不能.*终端.*重命名/)
  assert.doesNotMatch(only, /大肥鱼|Codex|猫猫/)
  const group = nativePermissions(['codex', 'neko:gemini-pro', 'dsh'], ['claude'], { pytest: true })
  assert.match(group, /Codex 可运行本地命令/)
  assert.match(group, /猫猫使用文件工具/)
  assert.match(group, /大肥鱼.*单独计费/)
  assert.doesNotMatch(group, /ACP/)
})
