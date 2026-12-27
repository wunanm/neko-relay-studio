import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
test('channel messages use the registry and the orchestration store exclusively', () => {
  for (const file of ['relayApproval', 'room', 'channels']) {
    const code = source(`../../backend/src/orchestration/${file}.mts`)
    assert.doesNotMatch(code, /orcaEngine|tasks\.json|from ['"]node:child_process/)
    assert.doesNotMatch(code, /['"]codex['"]\s*,\s*['"]neko['"]/)
  }
  const ui = source('../src/channels/Conversation.tsx')
  assert.match(source('../src/channels/selectRoute.ts'), /\.canRelay/)
  assert.doesNotMatch(ui, /['"]codex['"]\s*,\s*['"]neko['"]|import .*\/(CrewRoom|Discussion)['"]/)
  assert.match(source('../src/channels/stream.ts'), /new EventSource/)
  for (const name of ['ChannelHeader', 'Composer', 'MessageStream', 'RelayGrantSheet'])
    assert.match(ui, new RegExp(`<${name}`))
  assert.match(source('../src/channels/MessageStream.tsx'), /<MessageBubble/)
  for (const file of readdirSync(new URL('../src/channels', import.meta.url)).filter((file) =>
    /\.tsx?$/.test(file)
  )) {
    assert.doesNotMatch(
      source(`../src/channels/${file}`),
      /['"](codex|neko|claude|dsh|Antigravity|Claude Code)['"]|neko:(?:gemini|claude)-/,
      file
    )
  }
  assert.doesNotMatch(source('../../backend/src/orchestration/drivers/catalog.mts'), /store\.mts/)
  for (const name of ['drafts', 'usePreferences'])
    assert.doesNotMatch(source(`../src/channels/${name}.ts`), /localStorage/)
  const app = source('../src/App.tsx')
  assert.doesNotMatch(app, /CrewRoom|RelayPane|relayApi\.(?:patchTask|createTask|adoptLane|submitReview)/)
  assert.doesNotMatch(source('../../backend/src/store.mts'), /createTaskStore|seedDemo/)
  assert.doesNotMatch(
    source('../../backend/src/server.mts'),
    /store\.(?:insert|update)\(|launchLanes|startCodex/
  )
  assert.doesNotMatch(
    source('../../backend/src/orchestration/drivers/channelMembers.mts'),
    /Antigravity|Claude Code|FISH_REASONING|gemini-|codex|dsh/
  )
})
