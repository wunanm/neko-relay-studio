import { required } from '../required.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { driverRuntime, type MemberHooks } from './drivers/runtime.mjs'
import { textAgents } from './textAgents.mjs'

test('injected pools keep under-review routes tied to active members across configuration changes', async () => {
  const main = { agentId: 'demo' },
    guest = { agentId: 'review' },
    external = { agentId: 'remote' }

  let hooks: MemberHooks | undefined
  let refreshes = 0
  const runtime = driverRuntime(
    {
      env: {},
      localAgents: [],
      memberHub: {
        consume: () => false,
        bind(input) {
          hooks = input
        },
      },
    },
    [
      () => ({
        members: [main],
        refresh() {
          refreshes++
        },
        chatOnly: () => [guest],
      }),
    ]
  )
  const stable = runtime.agents
  await runtime.refresh(true)
  assert.equal(refreshes, 1)
  assert.deepEqual(runtime.chatAgents(), [main, guest])
  required(hooks, 'hooks').apply({ disabled: ['demo'], custom: [], options: {} })
  runtime.replace([external])
  assert.deepEqual(runtime.chatAgents(), [external])
  assert.equal(stable, runtime.agents)
  required(hooks, 'hooks').apply({ disabled: [], custom: [], options: {} })
  assert.deepEqual(runtime.chatAgents(), [main, external, guest])
})
test('provider selector is not part of the connection used to match a grant', () => {
  const connection = { connectionId: 'dsh-direct', accountKey: 'fixture', configVersion: 1 }
  const account = { ...connection, providerId: 'bailian' }
  const [driver] = textAgents({}, [account], { modelId: 'fake' })
  assert.deepEqual(driver.connection, connection)
  assert.equal(driver.providerId, 'bailian')
  assert.equal(textAgents({}, [account, account], { modelId: 'fake' }).length, 0)
})
