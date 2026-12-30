// Assemble a standalone, offline Windows acceptance kit from specifically named
// public artifacts. Never copy the checkout, a profile or a signing key.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactName, checkSetup, parseManifest } from '../updates.mts'

const [current, previous, nodeDir, out] = process.argv.slice(2)
assert.ok(
  current && previous && nodeDir && out,
  'Expected current, previous, verified Node 22.23.4 directory, new output directory'
)
const project = fileURLToPath(new URL('../../', import.meta.url))
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const { version } = await json(path.join(project, 'desktop/package.json'))
const baseline = '3.6.0'
assert.notEqual(baseline, version)
const config = await json(path.join(current, 'preview-public.json'))
assert.equal(config.mode, 'test')
assert.equal(config.feed, '')
assert.deepEqual(await json(path.join(previous, 'preview-public.json')), config)
const sha = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
const runtimeNames = {
  'node.exe': 'dccc52de28d8df2ee22d2062424f8c563070d95d8ad70c54c4bf01d590dec14f',
  LICENSE: '8cc9bb466b19fc7e7cc99d03e9df1132021fda8b01eea2624c58bb372dbef576',
}
await mkdir(out)
const root = await realpath(out)
const records: [string, string][] = []
async function add(name: string, source: string | null, contents?: string) {
  const target = path.resolve(root, name)
  assert(target.startsWith(root + path.sep) && !name.includes('\\') && !name.includes('..'))
  await mkdir(path.dirname(target), { recursive: true })
  if (source) {
    assert((await lstat(source)).isFile())
    await copyFile(source, target)
  } else {
    assert(typeof contents === 'string')
    await writeFile(target, contents, { flag: 'wx' })
  }
  records.push([name, await sha(target)])
}
for (const [name, hash] of Object.entries(runtimeNames)) {
  const source = path.join(nodeDir, name)
  assert.equal(await sha(source), hash, 'Unexpected Node.js runtime or license')
  await add(`node/${name}`, source)
}
for (const [v, folder] of [
  [baseline, previous],
  [version, current],
]) {
  const name = artifactName('win32-x64', v)
  const installer = path.join(folder, name)
  const release = parseManifest(await json(`${installer}.update.json`), config)
  assert.equal(release.version, v)
  await checkSetup(installer, release)
  assert.equal((await readFile(`${installer}.sha256`, 'utf8')).trim().split(/\s+/)[0], release.sha256)
  for (const suffix of ['', '.update.json', '.sha256'])
    await add(`packages/${name}${suffix}`, installer + suffix)
}
for (const name of [
  'backend/scripts/verification-temp.mjs',
  'backend/src/tcpPort.mjs',
  ...[
    'check-windows-kit',
    'verify-release-win',
    'release-fixture',
    'audit-profile',
    'installed-check',
    'installed-maintenance',
    'verify-terminal',
    'verify-flight-package',
    'verifyCrashpad',
    'verify-win',
  ].map((f) => `desktop/scripts/${f}.mjs`),
])
  await add(`app/${name}`, path.join(project, '.dist-node', name))
await add(
  'app/desktop/package.json',
  null,
  JSON.stringify({ name: 'neko-offline-check', private: true, type: 'module', version })
)
await add('packages/preview-public.json', path.join(current, 'preview-public.json'))
const pkg = 'desktop/node_modules/playwright-core'
const deps = (await json(path.join(project, 'desktop/package.json'))).devDependencies
assert.equal((await json(path.join(project, pkg, 'package.json'))).version, deps['playwright-core'])
for (const item of await readdir(path.join(project, pkg), { recursive: true, withFileTypes: true })) {
  if (item.isDirectory()) continue
  assert(item.isFile())
  const src = path.join(item.parentPath, item.name)
  const rel = path.relative(project, src).split(path.sep).join('/')
  assert(rel.startsWith(`${pkg}/`))
  await add(`app/${rel}`, src)
}
const manual = [
  '# Neko Windows 独立验收包',
  '',
  '此包用于已授权的独立 Windows x64 图形桌面。内含本地测试签名版 ' +
    baseline +
    ' 和 ' +
    version +
    '、Node.js 22.23.4 与 Playwright Core。仅供测试，未获得正式发行签名。请勿安装测试证书或关闭系统防护。',
  '',
  '1. 先核对 ZIP 的 SHA-256，完整解压到本地可写的短路径，例如 D:\\NekoCheck。建议至少预留 5 GB 空间。请勿在网盘、共享路径、代码仓库或日常安装目录运行。',
  '2. 以普通用户双击 Run-Checks.cmd。可以断网运行。无需装 Node、Git、Go、Rust，亦无需账号或真实接口。若系统策略禁止运行，请保留提示并停止。',
  '3. 脚本在独立目录启动隐藏的桌面程序，运行本地虚构任务。检查首装、中文路径、缺少工具提示、两次交付记录、备份恢复与撤销、升级和回退，还会检查真实终端和重启。不会注册常用安装目录或创建快捷方式。',
  '4. 成功条件为窗口显示 PASS，且 Results 下本次 result.json 中 status 等于 passed。失败会保留本地诊断文件。只能在确认这台机器安装前确实干净时，才将结果记作独立空白系统验收。',
  '5. 对外复核只需提供本次 result.json 和系统是否未经开发环境配置的说明。日志、截图、安装目录与账户信息请留在本机。测试结束后可删除整个独立解压目录。',
  '',
  '本包不验证正式发行签名、真实云服务和实体手机。编程语言工具链在另一个已配置的测试环境中覆盖。',
].join('\r\n')
await add('README.md', null, manual)
const manifest = `${records
  .sort(([a], [b]) => a.localeCompare(b, 'en'))
  .map(([name, hash]) => `${hash}  ${name}`)
  .join('\n')}\n`
await writeFile(path.join(root, 'SHA256SUMS'), manifest, { flag: 'wx' })
const expected = await sha(path.join(root, 'SHA256SUMS'))
const launcher = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'cd /d "%~dp0" || exit /b 1',
  'set "NODE_OPTIONS="',
  'set "NODE_PATH="',
  'set "NODE_EXTRA_CA_CERTS="',
  'set "ELECTRON_RUN_AS_NODE="',
  'set "NEKO_VERIFY_IN_TREE="',
  'set "NEKO_CHECK_BASELINE_DIR="',
  'set "NEKO_CHECK_BASELINE="',
  'echo Checking Neko offline test files...',
  '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -Command "' +
    "$ErrorActionPreference='Stop'; $sha=[Security.Cryptography.SHA256]::Create(); " +
    'function Read-FileDigest($name){$inputFile=[IO.File]::OpenRead([IO.Path]::Combine($pwd.Path,$name));' +
    "try{[BitConverter]::ToString($sha.ComputeHash($inputFile)).Replace('-','')}finally{$inputFile.Dispose()}}; " +
    "if ((Read-FileDigest 'SHA256SUMS') -ne '" +
    expected +
    "') {exit 2}; " +
    "foreach($line in [IO.File]::ReadAllLines([IO.Path]::Combine($pwd.Path,'SHA256SUMS'),[Text.Encoding]::UTF8)){" +
    'if ($line.Length -lt 67 -or (Read-FileDigest $line.Substring(66)) -ne $line.Substring(0,64)) {exit 3}}' +
    '"',
  'if errorlevel 1 goto failed',
  '"%~dp0node\\node.exe" "%~dp0app\\desktop\\scripts\\check-windows-kit.mjs"',
  'if errorlevel 1 goto failed',
  'echo PASS - see the new Results folder.',
  'if /i not "%~1"=="--batch" pause',
  'exit /b 0',
  ':failed',
  'echo FAILED - Check the package hash and local logs. Do not disable security software.',
  'if /i not "%~1"=="--batch" pause',
  'exit /b 1',
  '',
].join('\r\n')
await writeFile(path.join(root, 'Run-Checks.cmd'), launcher, { flag: 'wx' })
console.log('Offline kit ready', version, baseline, records.length, 'checked files', expected)
