import { execFileSync } from 'node:child_process'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { inspectRuntime, readRuntime } from '../portableRuntime.mts'
import { sha } from '../profileStore.mts'
import { checkSetup, parseManifest } from '../updates.mts'
import { platformTarget } from './package-files.mts'

const platforms = [
  ['win32', 'x64'],
  ['win32', 'arm64'],
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
  ['linux', 'x64'],
  ['linux', 'arm64'],
]
export function matrix() {
  return platforms.map(([os, arch]) => {
    const { id, format } = platformTarget(os, arch)
    return {
      id,
      format,
      installer: { exe: 'Inno Setup', dmg: 'hdiutil', deb: 'dpkg-deb' }[format],
      credential: { exe: 'DPAPI', dmg: 'Keychain', deb: 'Secret Service / KWallet' }[format],
      shell: os === 'win32' ? 'PowerShell' : 'bash / sh',
      native: id === `${process.platform}-${process.arch}`,
    }
  })
}

// Keep failed runs in the record. A truncated run, a second run appended to the
// file or a report which drops skipped tests is not valid denominator evidence.
export function testCounts(log: string) {
  const map: Record<string, number> = {}
  for (const field of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms']) {
    const values = Array.from(
      log.replaceAll('\r', '').matchAll(new RegExp(`^# ${field} (\\d+(?:\\.\\d+)?)\\s*$`, 'gm'))
    )
    if (values.length !== 1) throw Error(`缺少唯一完整的 TAP 汇总 ${field}`)
    map[field] = Number(values[0][1])
    if (!Number.isFinite(map[field]) || (field !== 'duration_ms' && !Number.isSafeInteger(map[field])))
      throw Error('测试计数无效。')
  }
  if (map.tests === 0 || map.tests !== map.pass + map.fail + map.cancelled + map.skipped + map.todo)
    throw Error('测试分母与结果不一致。')
  return { ...map, passed: map.pass > 0 && !map.fail && !map.cancelled && !map.todo }
}

async function bounded(file: string, limit: number) {
  const info = await lstat(file)
  if (!info.isFile() || info.size < 1 || info.size > limit) throw Error('请提供大小合理的普通文件。')
  const raw = await readFile(file)
  return raw.toString(raw[0] === 255 && raw[1] === 254 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '')
}
async function json(file: string) {
  return JSON.parse(await bounded(file, 16384))
}

export async function inspectPackage(
  artifact: string,
  configFile: string | undefined,
  expected = platformTarget().id,
  executable?: string
) {
  const dir = path.dirname(artifact)
  if (!(await lstat(artifact)).isFile()) throw Error('安装包必须为普通文件。')
  const config = await json(configFile ?? path.join(dir, 'preview-public.json'))
  if (!configFile && config.mode !== 'test') throw Error('正式清单须提供独立固定的公钥配置。')
  if ((config.platform ?? 'win32-x64') !== expected) throw Error('公钥配置与本机平台不符。')
  const result = parseManifest(await json(`${artifact}.update.json`), config)
  const latest = parseManifest(await json(path.join(dir, 'latest.json')), config)
  if (
    result.name !== path.basename(artifact) ||
    result.sha256 !== latest.sha256 ||
    result.name !== latest.name ||
    result.size !== latest.size ||
    result.runtimeSha256 !== latest.runtimeSha256 ||
    result.executableSha256 !== latest.executableSha256
  )
    throw Error('安装包名称或两份更新清单不一致。')
  if ((await bounded(`${artifact}.sha256`, 512)).trim() !== `${result.sha256}  ${result.name}`)
    throw Error('校验文件不一致。')
  await checkSetup(artifact, result)
  if (result.runtimeSha256)
    readRuntime(`${artifact}.runtime.json`, config, result.version, result.runtimeSha256)
  if (executable && !result.runtimeSha256) throw Error('当前安装包无法核对 Unix 运行时清单。')
  const runtime =
    executable &&
    inspectRuntime(executable, config, result.version, result.runtimeSha256, result.executableSha256)
  return {
    name: result.name,
    platform: result.platform,
    version: result.version,
    bytes: result.size,
    sha256: result.sha256,
    ...(result.runtimeSha256 && { runtimeSha256: result.runtimeSha256 }),
    ...(runtime && { installedFiles: runtime.files.size }),
    channel: result.mode,
    manifest: 'Ed25519',
    keySource: configFile ? 'configured' : 'local-preview',
    publisher: result.mode === 'release' ? 'verified' : 'unverified',
    notarization: 'unverified',
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      build: { type: 'boolean' },
      artifact: { type: 'string' },
      executable: { type: 'string' },
      config: { type: 'string' },
      core: { type: 'string' },
      desktop: { type: 'string' },
      evidence: { type: 'string', multiple: true },
      out: { type: 'string' },
    },
  })
  const targets = matrix(),
    native = targets.find((t) => t.native)
  if (!native) throw Error('该平台未列入构建矩阵。')
  if (values.executable && !values.artifact) throw Error('需要匹配安装位置的原始安装包。')
  if (values.build) {
    if (!process.env.npm_execpath) throw Error('请使用 npm run matrix -- --build。')
    if (values.artifact || values.out || values.core || values.desktop || values.evidence)
      throw Error('先完成原生预览构建，再指定产物与日志生成记录。')
    if (process.env.NEKO_RELEASE === '1' || process.env.NEKO_SIGN_CERT || process.env.NEKO_UPDATE_URL)
      throw Error('矩阵构建只用于本地预览。')
    execFileSync(
      process.execPath,
      [process.env.npm_execpath, 'run', process.platform === 'win32' ? 'package:win' : 'package:unix'],
      {
        cwd: path.dirname(import.meta.dirname),
        stdio: 'inherit',
        windowsHide: true,
        env: { ...process.env, NEKO_ISOLATED_PREVIEW: '1', NEKO_VERIFY_PACKAGE: '1', NEKO_TEST_SIGN: '1' },
      }
    )
    return
  }
  const initialReport = {
    createdAt: new Date().toISOString(),
    target: native.id,
    os: release(),
    node: process.version,
    targets,
    tests: {} as Record<string, ReturnType<typeof testCounts> & { sha256: string }>,
    evidence: [] as { file: string; sha256: string }[],
    releaseApproved: false,
    pending: [
      'independent-host',
      'fresh-install',
      'real-project',
      'backup-restore',
      'upgrade-rollback',
      'platform-signature',
      ...(process.platform === 'darwin' ? ['notarization'] : []),
      'publication-consent',
    ],
  }
  const report: typeof initialReport & {
    package?: Awaited<ReturnType<typeof inspectPackage>>
    localValidation?: string
  } = initialReport
  if (values.artifact)
    report.package = await inspectPackage(
      path.resolve(values.artifact),
      values.config,
      native.id,
      values.executable
    )
  for (const suite of ['core', 'desktop'] as const) {
    const file = values[suite]
    if (file)
      report.tests[suite] = { ...testCounts(await bounded(file, 32 * 1024 * 1024)), sha256: await sha(file) }
  }
  for (const file of values.evidence ?? []) {
    await bounded(file, 32 * 1024 * 1024)
    // Do not publish log text, machine paths, access tokens or user data.
    report.evidence.push({ file: path.basename(file), sha256: await sha(file) })
  }
  const passed = !!report.package && report.tests.core?.passed && report.tests.desktop?.passed
  report.localValidation = passed
    ? 'passed'
    : Object.values(report.tests).some((t) => !t.passed)
      ? 'failed'
      : 'incomplete'
  const output = `${JSON.stringify(report, null, 2)}\n`
  if (values.out) await writeFile(values.out, output, { flag: 'wx' })
  process.stdout.write(output)
  if (report.localValidation === 'failed' || (values.out && !passed)) process.exitCode = 1
}

if (import.meta.main) await main()
