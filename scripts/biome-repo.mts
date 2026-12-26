import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(root, 'frontend/node_modules/@biomejs/biome/bin/biome')
const sourceFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(
    (name) =>
      /\.(?:[cm]?[jt]sx?|css|jsonc?)$/i.test(name) &&
      !/(?:^backend\/models\/|(?:^|\/)package-lock\.json$)/.test(name) &&
      name !== 'packages/protocol/runtime.mjs' &&
      existsSync(path.join(root, name))
  )
const files = process.argv.includes('--channels')
  ? sourceFiles.filter((name) =>
      /^(frontend\/src\/(?:shared|channels|phone)\/|backend\/src\/orchestration\/(?:drivers\/|channel|room|relay))/.test(
        name
      )
    )
  : sourceFiles
const untyped = sourceFiles.filter((name) => /\.[cm]?jsx?$/.test(name))
if (untyped.length) throw Error(`请将新增脚本迁到 TypeScript ${untyped.join(', ')}`)
if (!files.length) throw Error('No repository sources')
function run(command: string, inputs: string[]) {
  const args = [cli, command, '--max-diagnostics=20000', '--error-on-warnings', ...inputs]
  const options = { cwd: root, maxBuffer: 96 * 1024 ** 2 }
  const out = spawnSync(process.execPath, [...args, '--reporter=json'], { ...options, encoding: 'utf8' })
  if (out.error) throw out.error
  // Parse only the summary. Some Windows reporters emit unescaped paths in diagnostics.
  const summary = out.stdout?.match(/"summary"\s*:\s*(\{[^}]*\})/)?.[1]
  const counts = summary && JSON.parse(summary)
  if (
    out.status !== 0 ||
    !counts ||
    counts.unchanged !== inputs.length ||
    counts.skipped ||
    counts.errors ||
    counts.warnings ||
    counts.infos ||
    counts.diagnosticsNotPrinted ||
    counts.changed
  ) {
    spawnSync(process.execPath, [...args, '--verbose'], { cwd: root, stdio: 'inherit' })
    throw Error(`Incomplete or non-zero Biome ${command} scan ${summary}`)
  }
}
// Keep Windows command lines below the OS limit, including nested paths.
for (let start = 0; start < files.length; ) {
  let end = start,
    length = 0
  while (end < files.length && length < 16000) {
    length += files[end].length + 3
    end++
  }
  const batch = files.slice(start, end)
  if (process.argv.includes('--write')) {
    const result = spawnSync(process.execPath, [cli, 'format', '--write', ...batch], {
      cwd: root,
      stdio: 'inherit',
    })
    if (result.status !== 0) throw Error('格式化失败')
  }
  run('format', batch)
  run('lint', batch)
  start = end
}
console.log(`Biome · ${files.length} files · format and lint clean`)
