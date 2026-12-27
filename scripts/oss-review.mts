import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { clean, frontendNotices, inventory, regularFile, repo } from './oss-inventory.mts'

const revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
const model = 'backend/models/bge-small-zh-v1.5'
const notices = 'docs/OSS-NOTICES.txt'
const digests = {
  'model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
}
const runtimeTerms = [
  'backend/src/orchestration/workspace/ZLIB-LICENSE.txt',
  'backend/models/bge-small-zh-v1.5/LICENSE',
  'backend/models/bge-small-zh-v1.5/ONNXRUNTIME-LICENSE',
  'backend/node_modules/@huggingface/tokenizers/LICENSE',
  'backend/node_modules/@jitl/quickjs-ffi-types/LICENSE',
  'backend/node_modules/@jitl/quickjs-wasmfile-release-sync/LICENSE',
  'backend/node_modules/quickjs-emscripten-core/LICENSE',
  'backend/node_modules/smol-toml/LICENSE',
  'backend/node_modules/semver/LICENSE',
  'backend/node_modules/esbuild/LICENSE.md',
  'desktop/node_modules/node-forge/LICENSE',
  'desktop/node_modules/node-pty/LICENSE',
]
const text = (base: string, name: string) => clean(regularFile(base, name).toString('utf8'))
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function checkModel(base: string, data = regularFile) {
  const card = data(base, `${model}/README.md`).toString()
  const worker = data(
    base,
    base === repo
      ? 'backend/src/orchestration/semanticWorker.mts'
      : 'backend/src/orchestration/semanticWorker.mjs'
  ).toString()
  if (!card.includes(revision) || !card.includes('BAAI/bge-small-zh-v1.5'))
    throw Error('Review BGE provenance')
  for (const [name, digest] of Object.entries(digests)) {
    if (!worker.includes(`'${name}', '${digest}'`) || sha(data(base, `${model}/${name}`)) !== digest)
      throw Error(`BGE digest mismatch for ${name}`)
  }
  return { revision, assets: Object.keys(digests).length }
}

export function checkNotices(base: string, expected: string) {
  if (text(base, notices) !== clean(expected)) throw Error('Regenerate and review frontend notices')
  for (const name of runtimeTerms) {
    const terms = text(base, name)
    if (!terms || terms !== text(repo, name)) throw Error(`Missing or changed license for ${name}`)
  }
  for (const [file, owner] of [
    ['LICENSE', 'staoxiao'],
    ['ONNXRUNTIME-LICENSE', 'Microsoft Corporation'],
  ]) {
    const terms = text(base, `${model}/${file}`)
    if (
      !terms.includes(owner) ||
      !terms.includes('Permission is hereby granted') ||
      !terms.includes('THE SOFTWARE IS PROVIDED')
    )
      throw Error('Review MIT attribution')
  }
  return { runtimeLicenseFiles: runtimeTerms.length, frontendNotices: 'matched' }
}

// No diff bodies, ref names, authors, filenames or matched values are printed.
// Analyze committed sources only. This is a triage report, not a secret scanner.
export function reviewHistory() {
  const args = {
    cwd: repo,
    encoding: 'utf8' as const,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  }
  const git = (...parts: string[]) => execFileSync('git', parts, args)
  const paths = git('log', '--all', '--format=', '--name-only', '-z', '--no-renames', '--no-ext-diff').split(
    '\0'
  )
  const risky =
    /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|(?:auth|credentials|secrets|token)\.json|id_(?:rsa|ed25519)|[^/]+\.(?:pfx|p12|pem|key|sqlite))$/i
  const sources = [
    '*.md',
    '*.mts',
    '*.cts',
    '*.mjs',
    '*.js',
    '*.ts',
    '*.tsx',
    '*.py',
    '*.ps1',
    '*.cmd',
    '*.cjs',
  ]
  const pattern = String.raw`([a-z]:[\\/]+(users|neko)[\\/]+|/(users|home)/[a-z0-9_.-]+/)`
  const result = spawnSync(
    'git',
    ['grep', '--no-textconv', '-IlziE', pattern, 'HEAD', '--', ...sources],
    args
  )
  if (result.status !== 0 && result.status !== 1) throw Error('Unable to check tracked source paths')
  const hits = git(
    'log',
    '--all',
    '--no-ext-diff',
    '--no-textconv',
    '-i',
    '-G',
    pattern,
    '--format=%H',
    '--',
    ...sources
  )
  return {
    commits: Number(git('rev-list', '--all', '--count')),
    historicalRiskFilenames: new Set(paths.filter((name) => risky.test(name))).size,
    filesWithLocalPathHintsAtHead: result.stdout.split('\0').filter(Boolean).length,
    commitsWithLocalPathChanges: hits.trim().split(/\s+/).filter(Boolean).length,
    fullSecretReviewRequired: true,
  }
}

function stats(rows: ReturnType<typeof inventory>) {
  return Object.fromEntries(
    ['backend', 'desktop', 'frontend'].map((key) => {
      const here = rows.filter((row) => row.module === key)
      const run = here.filter((row) => !row.dev)
      const dev = here.filter((row) => row.dev)
      return [
        key,
        {
          run: run.length,
          dev: dev.length,
          directRun: run.filter((row) => row.direct).length,
          directDev: dev.filter((row) => row.direct).length,
          optionalRun: run.filter((row) => row.optional).length,
        },
      ]
    })
  )
}

export function report({
  history = false,
  list = false,
  installed,
}: {
  history?: boolean
  list?: boolean
  installed?: string
} = {}) {
  const dependencies = inventory()
  const bundle = frontendNotices(dependencies)
  const optionalPython = text(repo, 'backend/requirements35.txt')
    .split('\n')
    .map((line) => {
      if (!/^[\w.-]+==[\w.+-]+$/.test(line)) throw Error('Review Python dependency declaration')
      return line
    })
  function installedModel(installed: string) {
    const version = JSON.parse(regularFile(installed, 'package.json').toString()).version
    if (version.localeCompare('6.1.0', 'en', { numeric: true }) < 0) return checkModel(installed)
    const setup = regularFile(installed, 'desktop/memoryAssets.mjs').toString()
    if (!setup.includes(digests['model_quantized.onnx'])) throw Error('Missing optional model digest')
    checkModel(installed, (root, name) => regularFile(name.endsWith('.onnx') ? repo : root, name))
    return { revision, assets: 2, optional: 'model_quantized.onnx' }
  }
  return {
    scope: 'Material checks only. Rights and history require separate review.',
    source: { ...checkModel(repo), ...checkNotices(repo, bundle) },
    ...(installed && { installed: { ...installedModel(installed), ...checkNotices(installed, bundle) } }),
    npm: stats(dependencies),
    optionalPythonPins: optionalPython.length,
    ...(list && { dependencies, optionalPython }),
    ...(history && { history: reviewHistory() }),
  }
}
if (import.meta.main) {
  const { values } = parseArgs({
    options: { history: { type: 'boolean' }, list: { type: 'boolean' }, installed: { type: 'string' } },
  })
  if (values.installed !== undefined && !path.isAbsolute(values.installed))
    throw Error('Expected an absolute resources/app directory')
  console.log(JSON.stringify(report(values), null, 2))
}
