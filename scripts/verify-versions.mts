import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { productVersion } from '../backend/src/productVersion.mts'
export function verifyVersions(root: string, write = false) {
  const { build, release } = productVersion
  if (![build, release].every((v) => /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(v)))
    throw Error('版本号格式错误')
  const changed = new Map<string, string>()
  for (const dir of ['desktop', 'frontend', 'backend', 'packages/protocol', '']) {
    const names =
      dir === 'packages/protocol'
        ? ['package.json']
        : dir
          ? ['package.json', 'package-lock.json']
          : ['package-lock.json']
    for (const name of names) {
      const file = path.join(root, dir, name)
      if (!lstatSync(file).isFile()) throw Error('版本文件不是普通文件')
      const pkg = JSON.parse(readFileSync(file, 'utf8'))
      const targets = dir
        ? name === 'package.json'
          ? [pkg]
          : [pkg, pkg.packages['']]
        : [pkg.packages['packages/protocol']]
      if (!targets.every((x) => x && typeof x.version === 'string')) throw Error(`缺少版本 ${file}`)
      if (targets.every((x) => x.version === build)) continue
      for (const target of targets) target.version = build
      changed.set(file, `${JSON.stringify(pkg, null, 2)}\n`)
    }
  }
  if (!write && changed.size)
    throw Error(`构建版本不一致，请运行 npm run version:sync ${[...changed.keys()].join(', ')}`)
  if (write) for (const [file, data] of changed) writeFileSync(file, data)
  return productVersion
}
if (import.meta.main)
  console.log(
    verifyVersions(
      path.resolve(import.meta.dirname, '..'),
      process.argv.length === 3 && process.argv[2] === '--write'
    )
  )
