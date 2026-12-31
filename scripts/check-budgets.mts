import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build, type PluginBuild } from 'esbuild'
import { median, sampleDesktop } from './sample-desktop.mts'
import { sourceBudgets } from './source-budgets.mts'
import { verifyVersions } from './verify-versions.mts'

const root = path.resolve(import.meta.dirname, '..')
const kib = 1024
export const webLimits = {
  jsBytes: 345 * kib,
  cssBytes: 120 * kib,
  // One pinned SFC compiler, loaded only by the host for Vue changes.
  runtimeDependencies: 22,
  devDependencies: 13,
}
export function desktopLimits(platform: string) {
  const packages: Record<string, number> = { win32: 195, linux: 210, darwin: 240 }
  const packageMiB = packages[platform]
  if (!packageMiB) throw Error('未知打包平台')
  return {
    ...webLimits,
    firstJsBytes: 505 * kib,
    firstCssBytes: 155 * kib,
    idleKiB: 450 * kib,
    coldStartMs: 1450,
    installerBytes: packageMiB * kib * kib,
  }
}
export function violations(
  metrics: Record<string, number>,
  limits: Record<string, number>,
  runs?: readonly { idleKiB: number }[]
) {
  if (runs && runs.length !== 3) throw Error('桌面内存验收需要三次启动')
  return Object.entries(limits).flatMap(([name, cap]) => {
    // A low median across launches cannot hide a single over-budget launch.
    if (name === 'idleKiB' && runs) {
      return runs.flatMap(({ idleKiB }, i) => {
        const key = `idleKiB[${i + 1}]`
        if (!Number.isSafeInteger(idleKiB) || idleKiB <= 0) return [`${key} 缺少有效测量值`]
        return idleKiB > cap ? [`${key} ${idleKiB} > ${cap}`] : []
      })
    }
    const value = metrics[name]
    if (!Number.isSafeInteger(value) || value <= 0) return [`${name} 缺少有效测量值`]
    return value > cap ? [`${name} ${value} > ${cap}`] : []
  })
}

// Read the emitted module graph; a lazy import is only charged to the first
// screen if Chromium actually loads it. Static subimports count even without
// HTML preloads. Ignore source maps and module names mentioned in JS strings.
async function assetFile(web: string, asset: string) {
  if (!/^\/assets\/[\w.-]+\.(?:js|css)$/.test(asset)) throw Error('构建资源路径异常')
  const file = path.join(web, asset)
  if (!(await lstat(file)).isFile()) throw Error('无效的构建资源')
  return file
}
export async function initialAssets(web: string) {
  const html = await readFile(path.join(web, 'index.html'), 'utf8')
  const names = new Set<string>()
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    if (/^<link/i.test(tag) && !/\brel=["'](?:stylesheet|modulepreload)["']/i.test(tag)) {
      // Count fetched scripts and styles even when the browser will apply
      // them later. Ignore preloads for other resource types such as icons.
      if (!/\brel=["']preload["']/i.test(tag) || !/\bas=["'](?:style|script)["']/i.test(tag)) continue
    }
    const name = tag.match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1]
    if (!name) throw Error('入口脚本和样式必须来自本地构建产物')
    names.add(name)
  }
  if (![...names].some((n) => n.endsWith('.js')) || ![...names].some((n) => n.endsWith('.css')))
    throw Error('缺少前端入口')
  const { metafile } = await build({
    entryPoints: [...names],
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'size-check',
    platform: 'browser',
    format: 'esm',
    plugins: [
      {
        name: 'static-imports',
        setup(builder: PluginBuild) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (['dynamic-import', 'url-token'].includes(args.kind))
              return { path: args.path, external: true }
            const file = args.path.startsWith('./')
              ? path.posix.join(path.posix.dirname(args.importer), args.path)
              : args.path
            return { path: file, namespace: 'neko-assets' }
          })
          builder.onLoad({ filter: /.*/, namespace: 'neko-assets' }, async (args) => ({
            contents: await readFile(await assetFile(web, args.path)),
            loader: args.path.endsWith('.css') ? 'css' : 'js',
          }))
        },
      },
    ],
  })
  for (const file of Object.keys(metafile.inputs)) {
    if (!file.startsWith('neko-assets:')) throw Error('构建资源来源异常')
    names.add(file.slice('neko-assets:'.length))
  }
  return [...names].sort()
}
export async function assetBytes(web: string, names: Iterable<string>) {
  const stats = { jsBytes: 0, cssBytes: 0, gzipJsBytes: 0, gzipCssBytes: 0 }
  for (const name of new Set<string>(names)) {
    const bytes = await readFile(await assetFile(web, name))
    const js = name.endsWith('.js')
    stats[js ? 'jsBytes' : 'cssBytes'] += bytes.length
    stats[js ? 'gzipJsBytes' : 'gzipCssBytes'] += gzipSync(bytes).length
  }
  return stats
}

export function dependencyCounts(
  packages: {
    dependencies?: object
    devDependencies?: object
    peerDependencies?: object
    optionalDependencies?: object
  }[]
) {
  // Count declared edges per package. One dependency in two products consumes
  // two slots. Optional and peer edges do not disappear from the budget.
  let runtimeDependencies = 0,
    devDependencies = 0
  for (const pkg of packages) {
    runtimeDependencies += Object.keys({
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    }).length
    devDependencies += Object.keys(pkg.devDependencies ?? {}).length
  }
  return { runtimeDependencies, devDependencies }
}

export async function checkBudgets(options = {} as { exe?: string; artifact?: string; round?: 2 | 3 }) {
  const { exe, artifact } = options
  if (!!exe !== !!artifact) throw Error('桌面检查需要同时提供程序和安装包')
  const packages = await Promise.all(
    ['frontend', 'backend', 'desktop'].map(async (name) =>
      JSON.parse(await readFile(path.join(root, name, 'package.json'), 'utf8'))
    )
  )
  const { build: version, release } = verifyVersions(root)
  const app = exe
    ? path.resolve(path.dirname(exe), process.platform === 'darwin' ? '../Resources/app' : 'resources/app')
    : root
  const web = path.join(app, 'frontend/dist')
  const entries = await initialAssets(web)
  const metrics = { ...(await assetBytes(web, entries)), ...dependencyCounts(packages) }
  const limits = exe ? desktopLimits(process.platform) : webLimits
  const runs = []
  const loaded = new Set(entries)
  if (exe && artifact) {
    const setup = await lstat(artifact)
    if (!setup.isFile()) throw Error('未找到安装包')
    for (let i = 0; i < 3; i++) {
      const { assets, ...run } = await sampleDesktop(exe, version)
      for (const name of assets) loaded.add(name)
      runs.push(run)
    }
    const first = await assetBytes(web, loaded)
    Object.assign(metrics, {
      installerBytes: setup.size,
      coldStartMs: median(runs.map((run) => run.coldStartMs)),
      idleKiB: median(runs.map((run) => run.idleKiB)),
      maxIdleKiB: Math.max(...runs.map((run) => run.idleKiB)),
      rssKiB: median(runs.map((run) => run.rssKiB)),
      maxRssKiB: Math.max(...runs.map((run) => run.rssKiB)),
      firstJsBytes: first.jsBytes,
      firstCssBytes: first.cssBytes,
    })
  }
  const source = await sourceBudgets(root)
  const failures = [...violations(metrics, limits, exe ? runs : undefined), ...source.over]
  const target = artifact ? `${process.platform}-${process.arch}` : 'web'
  const idleMetric = process.platform === 'linux' ? 'PSS' : 'workingSetSum'
  if (artifact)
    console.log(
      'Neko idle KiB',
      idleMetric,
      JSON.stringify(runs.map(({ idleKiB, rssKiB }) => ({ idleKiB, rssKiB })))
    )
  const at = new Date().toISOString()
  const report = {
    version,
    release,
    at,
    target,
    ...(artifact ? { idleMetric } : {}),
    metrics,
    limits,
    entries,
    lines: source.measured,
    loaded: [...loaded].sort(),
    runs,
    failures,
  }
  const directory = path.join(root, 'desktop/build/budgets')
  await mkdir(directory, { recursive: true })
  const data = `${JSON.stringify(report, null, 2)}\n`
  await writeFile(path.join(directory, `${version}-${target}-${at.replace(/[:.]/g, '-')}.json`), data, {
    flag: 'wx',
  })
  const suffix = options.round ? `.round${options.round}` : ''
  if (artifact) await writeFile(`${artifact}.budgets${suffix}.json`, data)
  console.log(
    options.round ? `Neko stability ${options.round}` : 'Neko budgets',
    target,
    JSON.stringify(metrics)
  )
  if (failures.length) throw Error(failures.join('\n'))
  return report
}

if (process.argv[1] && (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 2) await checkBudgets()
  else if (process.argv.length === 4)
    await checkBudgets({ exe: path.resolve(process.argv[2]), artifact: path.resolve(process.argv[3]) })
  else throw Error('node scripts/check-budgets.mts [程序路径 安装包路径]')
}
