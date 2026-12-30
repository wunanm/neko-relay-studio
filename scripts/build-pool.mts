// Build the optional acceleration binary separately from JS compilation.
// No third-party code is executed at install time. Windows builds statically
// link the hash-pinned zlib source. Linux uses the distribution's dev packages.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fingerprint,
  nativeFiles,
  nativeFolder,
  nativeSupported,
  verifyPoolBuild,
} from '../backend/src/orchestration/workspace/nativeBinding.mts'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const source = path.join(root, nativeFolder, 'nativePool.cc')
const dest = path.join(root, '.dist-node', nativeFolder)
const zlibHash = '02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584'

function folder(name: string) {
  let dir = root
  for (const part of path.relative(root, name).split(path.sep)) {
    if (!part || part === '..' || path.isAbsolute(part)) throw Error('无效的原生构建位置。')
    dir = path.join(dir, part)
    if (!existsSync(dir)) mkdirSync(dir)
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) throw Error('构建目录不能重定向。')
  }
}
function run(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  execFileSync(program, args, { cwd, env, windowsHide: true, stdio: 'inherit', timeout: 180000 })
}
function compileWindows(cwd: string, output: string) {
  const arch = process.arch
  if (arch !== 'x64' && arch !== 'arm64') throw Error('需要 Windows x64 或 ARM64 编译环境。')
  const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const programFiles = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const locator = path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const vs = execFileSync(
    locator,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      arch === 'arm64'
        ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64'
        : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8', windowsHide: true }
  ).trim()
  if (!path.isAbsolute(vs)) throw Error('请安装支持 C++ 的 Visual Studio 2022 及 Windows SDK。')
  const version = readFileSync(
    path.join(vs, 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'),
    'utf8'
  ).trim()
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('无法解析 MSVC 版本。')
  const vc = path.join(vs, 'VC/Tools/MSVC', version)
  const bin = path.join(
    vc,
    'bin',
    arch === 'arm64' && existsSync(path.join(vc, 'bin/Hostarm64/arm64/cl.exe')) ? 'Hostarm64' : 'Hostx64',
    arch
  )
  const cl = path.join(bin, 'cl.exe')
  const sdk = path.join(programFiles, 'Windows Kits/10')
  const build = readdirSync(path.join(sdk, 'Include'))
    .filter(
      (n) =>
        /^10\.0\.\d+\.0$/.test(n) &&
        existsSync(path.join(sdk, 'Lib', n, 'um', arch, 'bcrypt.lib')) &&
        existsSync(path.join(sdk, 'Lib', n, 'ucrt', arch, 'libucrt.lib')) &&
        existsSync(path.join(sdk, 'Include', n, 'um/Windows.h'))
    )
    .sort((a, b) => Number(b.split('.')[2]) - Number(a.split('.')[2]))[0]
  if (!build) throw Error('缺少 Windows 10/11 SDK。')
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    TEMP: cwd,
    TMP: cwd,
    PATH: [bin, path.join(sdk, 'bin', build, 'x64'), system].join(';'),
    INCLUDE: [
      path.join(vc, 'include'),
      ...['um', 'shared', 'ucrt', 'winrt'].map((n) => path.join(sdk, 'Include', build, n)),
    ].join(';'),
    LIB: [
      path.join(vc, 'lib', arch),
      path.join(sdk, 'Lib', build, 'um', arch),
      path.join(sdk, 'Lib', build, 'ucrt', arch),
    ].join(';'),
  }
  const archive = path.join(root, '.dist-node', 'zlib-1.4.tar.gz')
  if (!existsSync(archive)) {
    const tmp = path.join(cwd, 'zlib.tar.gz')
    run(
      path.join(system, 'curl.exe'),
      [
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--fail',
        '--show-error',
        '--silent',
        '--location',
        '--max-time',
        '120',
        '--output',
        tmp,
        'https://www.zlib.net/zlib-1.4.tar.gz',
      ],
      cwd
    )
    if (fingerprint(readFileSync(tmp)) !== zlibHash) throw Error('zlib 下载校验失败。')
    renameSync(tmp, archive)
  }
  const stat = lstatSync(archive)
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 2 * 1024 * 1024 ||
    fingerprint(readFileSync(archive)) !== zlibHash
  )
    throw Error('zlib 源码与指定的 SHA-256 不匹配。')
  run(path.join(system, 'tar.exe'), ['-xzf', archive], cwd)
  const z = path.join(cwd, 'zlib-1.4')
  const names = [
    'adler32',
    'crc32',
    'deflate',
    'infback',
    'inffast',
    'inflate',
    'inftrees',
    'trees',
    'uncompr',
    'zutil',
  ]
  const common = ['/nologo', '/O2', '/MT', '/DZLIB_CONST', `/I${z}`]
  run(
    cl,
    [...common, '/c', '/W3', '/D_CRT_SECURE_NO_WARNINGS', ...names.map((n) => path.join(z, `${n}.c`))],
    cwd,
    env
  )
  run(
    cl,
    [
      ...common,
      '/std:c++20',
      '/EHsc',
      '/utf-8',
      '/W4',
      '/WX',
      '/DNOMINMAX',
      '/DUNICODE',
      '/D_UNICODE',
      `/Fe:${output}`,
      source,
      ...names.map((n) => `${n}.obj`),
      'bcrypt.lib',
      'ntdll.lib',
      '/link',
      '/DYNAMICBASE',
      '/NXCOMPAT',
      '/Brepro',
    ],
    cwd,
    env
  )
}

function build() {
  if (!nativeSupported) {
    console.log('当前平台使用标准工作区实现。')
    return
  }
  if (process.argv.includes('--check')) {
    console.log('Verified', verifyPoolBuild(dest, source))
    return
  }
  folder(dest)
  const tmp = mkdtempSync(path.join(dest, '.build-'))
  const [program, metadata] = nativeFiles
  try {
    const output = path.join(tmp, program)
    if (process.platform === 'win32') compileWindows(tmp, output)
    else
      run(
        process.platform === 'darwin' ? '/usr/bin/clang++' : 'g++',
        [
          '-Wall',
          '-Wextra',
          '-Wpedantic',
          '-Werror',
          '-std=c++20',
          '-O3',
          source,
          '-pthread',
          '-lz',
          ...(process.platform === 'darwin' ? [] : ['-lcrypto']),
          '-o',
          output,
        ],
        tmp
      )
    const record = {
      version: 1,
      platform: process.platform,
      arch: process.arch,
      source: fingerprint(readFileSync(source)),
      binary: fingerprint(readFileSync(output)),
    }
    writeFileSync(path.join(tmp, metadata), JSON.stringify(record), { flag: 'wx' })
    verifyPoolBuild(tmp, source)
    for (const name of nativeFiles) {
      const file = path.join(dest, name)
      if (existsSync(file)) {
        const old = lstatSync(file)
        if (!old.isFile() || old.nlink !== 1) throw Error('无法替换重定向的原生组件。')
      }
      renameSync(path.join(tmp, name), file)
    }
    console.log('Built', verifyPoolBuild(dest, source), record.binary)
  } finally {
    if (path.dirname(tmp) === dest && realpathSync.native(tmp) === tmp)
      rmSync(tmp, { recursive: true, force: true, maxRetries: 4 })
  }
}
build()
