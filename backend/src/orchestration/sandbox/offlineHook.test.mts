import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { offlineTest } from './offlineHook.mts'

test('offline child denies network entry points before user modules and keeps ordinary imports usable', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      `--import=${offlineTest}`,
      '--input-type=module',
      '-e',
      `
 import assert from 'node:assert/strict'
 import {createRequire} from 'node:module'
 const deny={code:'NETWORK_BLOCKED'}
 const require=createRequire(process.cwd()+'/sample.cjs')
 assert.equal(process.getBuiltinModule('node:path').sep,require('path').sep)
 for(const id of ['net','node:https','tls','http2','dns/promises','inspector','node:worker_threads','child_process']){
  assert.throws(()=>process.getBuiltinModule(id),deny)
 }
 await assert.rejects(import('node:dns/promises'),deny)
 assert.throws(()=>require('http'),deny)
 assert.throws(()=>fetch(),deny)
 assert.throws(()=>new WebSocket(),deny)
 assert.throws(()=>process.binding('test'),deny)
 assert.throws(()=>process._linkedBinding('test'),deny)
 assert.equal(Object.getOwnPropertyDescriptor(process,'getBuiltinModule').configurable,false)
 `,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 }
  )
  assert.equal(child.status, 0, child.stderr)
})
