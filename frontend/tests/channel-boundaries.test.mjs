
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const source = file => readFileSync(new URL(file, import.meta.url), 'utf8')
test('channel messages use the registry and the orchestration store exclusively', () => {
  for(const file of ['relayApproval','room','channels']) {
    const code = source('../../backend/src/orchestration/'+file+'.mjs')
    assert.doesNotMatch(code, /orcaEngine|tasks\.json|from ['"]node:child_process/)
    assert.doesNotMatch(code, /['"]codex['"]\s*,\s*['"]neko['"]/)
  }
  const ui = source('../src/channels/Conversation.tsx')
  assert.match(ui,/\.canRelay/)
  assert.doesNotMatch(ui,/['"]codex['"]\s*,\s*['"]neko['"]|import .*\/(CrewRoom|Discussion)['"]/)
  assert.match(ui,/neko:channel-activity/)
})
