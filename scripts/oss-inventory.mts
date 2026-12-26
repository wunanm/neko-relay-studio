// Offline only. Project license decisions belong to the rights holders.
import { readFileSync, lstatSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const repo = path.resolve(import.meta.dirname, '..')
const modules = ['frontend', 'backend', 'desktop']

// Read only ordinary files reached through ordinary directories. Never interpret
// a package's license field as a filename or execute a dependency to inspect it.
export function regularFile(base: string, relative: string) {
  let current = base
  const parts = relative.split('/')
  for (const [index, part] of parts.entries()) {
    if (!part || /^\.\.?$|[\\:]/.test(part)) throw Error('Invalid inventory path')
    current = path.join(current, part)
    const stat = lstatSync(current)
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw Error('Expected an ordinary inventory entry')
    }
  }
  return readFileSync(current)
}

export const clean = (text: string) =>
  text
    .replaceAll('\r\n', '\n')
    .replace(/[ \t]+$/gm, '')
    .trim()
const sourceText = (name: string) => clean(regularFile(repo, name).toString('utf8'))
const json = (name: string) => JSON.parse(sourceText(name))

// Count installation locations, including optional platform variants, not unique names.
type DependencyGroups = { dependencies?: object; devDependencies?: object; optionalDependencies?: object }
type LockedPackage = DependencyGroups & {
  version?: string
  license?: string
  integrity?: string
  dev?: boolean
  optional?: boolean
}
export function lockRows(
  module: string,
  manifest: DependencyGroups,
  lock: { packages: Record<string, LockedPackage>; lockfileVersion: number }
) {
  const top = lock.packages?.['']
  if (!top || lock.lockfileVersion !== 3) throw Error('Expected an npm v3 lockfile')
  const direct = new Set()
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
    const declared = manifest[key] ?? {}
    if (!isDeepStrictEqual(declared, top[key] ?? {})) throw Error(`${module} ${key} differs from lockfile`)
    for (const name of Object.keys(declared)) direct.add(`node_modules/${name}`)
  }
  const rows = []
  for (const [location, metadata] of Object.entries<{
    version?: string
    license?: string
    integrity?: string
    dev?: boolean
    optional?: boolean
  }>(lock.packages)) {
    if (!location) continue
    if (
      !/^(?:node_modules\/(?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/node_modules\/(?:@[\w.-]+\/)?[\w-][\w.-]*)*$/.test(
        location
      )
    ) {
      throw Error('Unexpected npm lock location')
    }
    const name = location.split('node_modules/').at(-1)
    const { version, license, integrity } = metadata
    if (!name || !version || !license || !integrity || license === 'UNLICENSED')
      throw Error(`Incomplete lock metadata for ${name}`)
    if (!/^[\w.+-]+$/.test(version) || !/^[\w.()+ -]+$/.test(license))
      throw Error(`Review metadata for ${name}`)
    rows.push({
      module,
      location,
      name,
      version,
      license,
      direct: direct.delete(location),
      dev: metadata.dev === true,
      optional: metadata.optional === true,
    })
  }
  if (direct.size) throw Error(`Missing direct dependency in ${module}`)
  return rows
}

export function inventory() {
  return modules.flatMap((module) =>
    lockRows(module, json(`${module}/package.json`), json(`${module}/package-lock.json`))
  )
}

function qrNotice(dir: string) {
  // This package has no LICENSE file. Keep its own attribution, trademark
  // note and license link, followed by the standard MIT grant and disclaimer.
  const header = sourceText(`${dir}/dist/qrcode.mjs`).split('\n').slice(0, 16).join('\n')
  if (
    !header.includes('Copyright (c) 2009 Kazuhiko Arase') ||
    !header.includes('MIT license') ||
    !header.includes('DENSO WAVE')
  ) {
    throw Error('Review QR attribution')
  }
  const mit = sourceText('backend/models/bge-small-zh-v1.5/LICENSE')
  const start = mit.indexOf('Permission is hereby granted')
  if (start < 0) throw Error('MIT text not found')
  return `${header}\n\n${mit.slice(start)}`
}

export function frontendNotices(rows = inventory()) {
  const grouped = new Map()
  for (const row of rows) {
    if (row.module !== 'frontend' || row.dev) continue
    const dir = `frontend/${row.location}`
    const pkg = json(`${dir}/package.json`)
    if (pkg.version !== row.version || pkg.name !== row.name || pkg.license !== row.license)
      throw Error(`Review installed dependency ${row.name} against lockfile`)
    const terms = row.name === 'qrcode-generator' ? qrNotice(dir) : sourceText(`${dir}/LICENSE`)
    if (!terms) throw Error(`Missing license text for ${row.name}`)
    if (!grouped.has(terms)) grouped.set(terms, [])
    grouped.get(terms).push(`${row.name}@${row.version} (${row.license})`)
  }
  if (!grouped.size) throw Error('No frontend runtime dependencies')
  const sections = [
    'Neko Relay Studio | Third-party notices',
    'Frontend production dependency tree, including transitive packages.\nSome modules may be omitted from a particular optimized build.',
    'These notices apply to the components named below. They do not grant rights to Neko code, branding or artwork.',
  ]
  for (const [terms, names] of grouped) sections.push(`---\n${names.join('\n')}\n\n${terms}`)
  return `${sections.join('\n\n')}\n`
}

// Pipe to a review file after npm ci. The script itself writes only to stdout.
if (import.meta.main) process.stdout.write(frontendNotices())
