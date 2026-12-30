import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createStage, retireStage } from './staging-cleanup.mts'
import { standaloneEnvironment } from './verifyCrashpad.mts'

const desktop = path.resolve(import.meta.dirname, '..')
const dist = path.join(desktop, 'node_modules/electron/dist')
const root = path.resolve(process.argv[2] || path.dirname(desktop))
const mobile = process.argv[4] === '--mobile'
const cloudwave = process.argv[4] === '--cloudwave'
const output = path.resolve(process.argv[3] || path.join(desktop, 'build'))
const stage = await createStage(desktop)
const dir = stage.dir
try {
  const app = path.join(dir, 'resources', 'app')
  await mkdir(app, { recursive: true })
  await mkdir(path.join(dir, 'locales'))
  for (const name of await readdir(dist)) {
    if (/^(?:electron\.exe|icudtl.dat|vk_swiftshader_icd\.json)$|\.(?:dll|bin|pak)$/i.test(name))
      await copyFile(path.join(dist, name), path.join(dir, name))
  }
  for (const name of ['en-US.pak', 'zh-CN.pak'])
    await copyFile(path.join(dist, 'locales', name), path.join(dir, 'locales', name))
  await copyFile(
    path.join(
      import.meta.dirname,
      '../../.dist-node/desktop/scripts',
      mobile ? 'verify-mobile.mjs' : cloudwave ? 'verify-cloudwave.mjs' : 'verify-project.mjs'
    ),
    path.join(app, 'main.mjs')
  )
  await writeFile(
    path.join(app, 'package.json'),
    JSON.stringify({ name: 'neko-acceptance', main: 'main.mjs', type: 'module' })
  )
  const out = execFileSync(path.join(dir, 'electron.exe'), ['--no-first-run', root, output], {
    env: standaloneEnvironment(process.env),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 125000,
  })
  console.log(out)
  assert.match(out, mobile ? /PASS mobile/ : cloudwave ? /Cloudwave 8 \/ 8/ : /PASS npm build/)
} finally {
  await retireStage(desktop, stage)
}
