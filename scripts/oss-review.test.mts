import assert from 'node:assert/strict'
import test from 'node:test'
import { checkModel, checkNotices, report } from './oss-review.mts'
import { frontendNotices, lockRows, regularFile, repo } from './oss-inventory.mts'
import { runtimeFiles } from '../desktop/scripts/runtimeFiles.mts'

test('OSS / npm distinguishes dev and optional platform records and rejects drift', () => {
  const manifest = { dependencies: { pkg: '^1.0.0' }, devDependencies: { qa: '^2.0.0' } }
  const metadata = { integrity: 'sha512-fixture', version: '1.0.0', license: 'MIT' }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': manifest,
      'node_modules/pkg': metadata,
      'node_modules/pkg/node_modules/@test/optional': { ...metadata, optional: true },
      'node_modules/qa': { ...metadata, version: '2.0.0', dev: true },
    },
  }
  const rows = lockRows('example', manifest, lock)
  assert.deepEqual(
    rows.map(({ name, direct, dev, optional }) => [name, direct, dev, optional]),
    [
      ['pkg', true, false, false],
      ['@test/optional', false, false, true],
      ['qa', true, true, false],
    ]
  )
  assert.throws(() => lockRows('example', {}, lock), /differs/)
  const changed = (key: string, value: unknown) =>
    lockRows('example', manifest, { ...lock, packages: { ...lock.packages, [key]: value } })
  assert.throws(() => changed('node_modules/pkg', { ...metadata, license: '' }), /metadata/)
  assert.throws(() => changed('node_modules/pkg', { ...metadata, integrity: '' }), /metadata/)
  assert.throws(() => changed('node_modules/../sample', metadata), /location/)
  assert.throws(() => regularFile(repo, 'docs/../other'), /inventory path/)
})

test('OSS / packaged frontend attribution follows the production lock including nested icons and QR', async () => {
  const notices = frontendNotices()
  const { dependencies } = report({ list: true })
  assert(dependencies)
  for (const row of dependencies.filter((dep) => dep.module === 'frontend' && !dep.dev))
    assert.ok(notices.includes(`${row.name}@${row.version} (${row.license})`))
  assert.match(notices, /DENSO WAVE/)
  assert.match(notices, /Cole Bemis/)
  assert.doesNotMatch(notices, /@biomejs\//)
  assert.throws(() => checkNotices(repo, `${notices}unexpected`), /Regenerate/)
  const files = await runtimeFiles(repo)
  for (const name of [
    'docs/OSS-NOTICES.txt',
    'backend/src/orchestration/workspace/ZLIB-LICENSE.txt',
    'backend/models/bge-small-zh-v1.5/LICENSE',
    'backend/models/bge-small-zh-v1.5/ONNXRUNTIME-LICENSE',
  ])
    assert.ok(files.includes(name))
})

test('OSS / BGE rejects changed assets or source revision before any inference', () => {
  const damaged = (suffix: string) =>
    checkModel(repo, (base, relative) =>
      relative.endsWith(suffix) ? Buffer.from('changed') : regularFile(base, relative)
    )
  assert.throws(() => damaged('README.md'), /provenance/)
  assert.throws(() => damaged('model_quantized.onnx'), /digest mismatch/)
  assert.throws(() => damaged('semanticWorker.mts'), /digest mismatch/)
  assert.equal(checkModel(repo).assets, 3)
})
