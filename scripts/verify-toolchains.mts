// Windows-only, opt-in. Use a prepared tool directory, never modify the user's PATH.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || !process.argv[2])
  throw Error('Usage on Windows: node scripts/verify-toolchains.mts TOOL_DIRECTORY [--check]')
const root = path.resolve(process.argv[2])
const rust = path.join(root, 'rustup/toolchains/stable-x86_64-pc-windows-gnu/bin')
const backend = fileURLToPath(new URL('../backend', import.meta.url))
function installed(name: string) {
  return execFileSync('where.exe', [name], { encoding: 'utf8' }).split(/\r?\n/)[0]
}
const tools = {
  NEKO_TEST_PYTHON: installed('python.exe'),
  NEKO_TEST_UV: installed('uv.exe'),
  NEKO_TEST_WHEELS: path.join(root, 'wheels'),
  RUSTUP_HOME: path.join(root, 'rustup'),
  CARGO_HOME: path.join(root, 'cargo'),
  NEKO_GO_EXECUTABLE: path.join(root, 'go/bin/go.exe'),
  NEKO_RUSTC_EXECUTABLE: path.join(rust, 'rustc.exe'),
  NEKO_RUSTDOC_EXECUTABLE: path.join(rust, 'rustdoc.exe'),
  NEKO_CARGO_EXECUTABLE: path.join(rust, 'cargo.exe'),
}
for (const [name, file] of Object.entries(tools)) {
  if (!existsSync(file)) throw Error(`Missing ${name}`)
}
if (!readdirSync(tools.NEKO_TEST_WHEELS).some((name) => /^pytest-.*\.whl$/.test(name)))
  throw Error('Missing offline pytest wheel')
if (process.argv[3] === '--check') console.log('Tool paths found')
else {
  if (process.argv.length !== 3) throw Error('Unexpected option')
  const result = spawnSync('cmd.exe', ['/d', '/c', 'npm.cmd test'], {
    cwd: backend,
    env: { ...process.env, ...tools, NEKO_TEST_CODEX: '1', NEKO_TEST_TOOLCHAINS: '1' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 ** 2,
    windowsHide: true,
  })
  if (result.error) throw result.error
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  if (result.status !== 0 || !/^# skipped 0\r?$/m.test(result.stdout))
    throw Error('Backend tests failed or skipped')
}
