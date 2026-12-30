// Compare installed runtime files with the source and built assets on the same platform.
// Only counts and the tree digest go into the portable report.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { compilerDeclaration, nodeTypeFiles } from '../../backend/src/orchestration/hostTypes.mts'

const root = path.resolve(import.meta.dirname, '../..')
const digest = (buffer: Buffer | string) => createHash('sha256').update(buffer).digest('hex')

export async function inventory(app: string) {
  const { platformTarget } = await import('./package-files.mts')
  const meta = JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8'))
  const config = JSON.parse(await readFile(path.join(app, 'desktop/release.json'), 'utf8'))
  const source = JSON.parse(await readFile(path.join(root, 'desktop/package.json'), 'utf8'))
  assert.equal(meta.name, 'neko-relay-studio')
  assert.equal(meta.main, 'desktop/main.mjs')
  assert.equal(meta.version, source.version)
  const target = platformTarget()
  assert.equal(config.platform ?? 'win32-x64', target.id)
  assert.ok(['test', 'release'].includes(config.mode))
  assert.ok(config.publicKey)
  const { runtimeFiles, frontendFiles, runtimeContent } = await import('./runtimeFiles.mts')
  const traced = await runtimeFiles(root),
    web = await frontendFiles(root)
  const expected = new Set([...traced, ...web, compilerDeclaration, ...(await nodeTypeFiles(root))])
  for (const file of [
    'backend/src/orchestration/projectTests.mjs',
    'backend/src/orchestration/targetRunners.mjs',
    'frontend/dist/index.html',
    'frontend/dist/sprites/helium-idle.webp',
    'frontend/dist/sprites/helium-atlas.webp',
    'backend/node_modules/smol-toml/dist/index.cjs',
    'backend/node_modules/@vue/compiler-sfc/dist/compiler-sfc.esm-browser.js',
    'desktop/node_modules/playwright-core/lib/utilsBundleImpl/index.js',
  ]) {
    assert.ok((await readFile(path.join(app, file))).length > 0)
  }
  const files = []
  for (const e of await readdir(app, { recursive: true, withFileTypes: true })) {
    if (e.isDirectory()) continue
    assert.ok(e.isFile())
    const absolute = path.join(e.parentPath, e.name)
    const file = path.relative(app, absolute).split(path.sep).join('/')
    assert.doesNotMatch(
      file,
      /(?:^|\/)(?:\.git|\.env|\.codex|\.relay|\.ssh|\.aws|data|members\.json|tasks\.json|(?:go|cargo|rustc|rustdoc|codex|agy|python)\.exe)(?:$|\/)|\.(?:sqlite|pfx|pem|key|log)$/i
    )
    const data = await readFile(absolute)
    // Both generated metadata files were checked separately above.
    if (file !== 'desktop/release.json' && file !== 'package.json') {
      assert.ok(
        expected.delete(file) ||
          /^backend\/node_modules\/@vue\/compiler-sfc\/(?:LICENSE|dist\/compiler-sfc\.esm-browser\.js)$/.test(
            file
          ) ||
          /^desktop\/node_modules\/playwright-core\/(?:LICENSE|ThirdPartyNotices\.txt|lib\/utilsBundleImpl\/index\.js)$/.test(
            file
          ) ||
          /^node_modules\/typescript\/(?:LICENSE\.txt|lib\/(?:_tsc\.js|lib[.\w-]*\.d\.ts))$/.test(file) ||
          /^(?:desktop\/node_modules\/(?:node-pty|node-forge)|backend\/node_modules\/(?:onnxruntime-web|onnxruntime-common|@huggingface\/tokenizers|smol-toml|esbuild|semver|quickjs-emscripten-core|@jitl\/(?:quickjs-ffi-types|quickjs-wasmfile-release-sync)))\//.test(
            file
          ) ||
          file.startsWith(`backend/node_modules/${target.esbuild}/`),
        file
      )
      assert.ok(data.equals(await runtimeContent(root, file)), `Source differs from installed file ${file}`)
    }
    files.push(`${file}\0${digest(data)}`)
  }
  assert.deepEqual([...expected], [])
  return {
    files: files.length,
    traced: traced.length,
    web: web.length,
    treeSha256: digest(files.sort().join('\n')),
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 3, 'Pass the installed resources/app directory.')
  console.log(JSON.stringify(await inventory(await realpath(process.argv[2])), null, 2))
}
