// Offline audit of the 3.6.2 acceptance bundle. Verify the reference checksum
// of SHA256SUMS separately. Local preview keys do not establish a publisher.
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { verifyKitResult } from './verify-kit-result.mjs'

const root = path.resolve(
  process.argv[2] ??
    (path.basename(import.meta.dirname) === 'scripts'
      ? path.join(import.meta.dirname, '../desktop/build/final-delivery-3.6.2')
      : import.meta.dirname)
)
const current = '3.6.2',
  previous = '3.6.1',
  baseline = '3.6.0'
const files = new Map()
const read = async (name: string) => {
  assert(files.has(name), `Missing evidence ${name}`)
  return (await readFile(path.join(root, name), 'utf8')).replace(/^\uFEFF/, '')
}
const json = async (name: string) => JSON.parse(await read(name))
async function walk(prefix = '') {
  for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const file = prefix + item.name
    assert(!item.isSymbolicLink() && !item.name.includes('\\'))
    if (item.isDirectory()) await walk(`${file}/`)
    else {
      assert(item.isFile(), `Unexpected special file ${file}`)
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path.join(root, file))) hash.update(chunk)
      files.set(file, hash.digest('hex'))
    }
  }
}
await walk()
const stated = new Set()
for (const line of (await read('SHA256SUMS')).trimEnd().split(/\r?\n/)) {
  const m = /^([a-f0-9]{64}) {2}(.+)$/.exec(line)
  assert(m && m[2] !== 'SHA256SUMS' && !stated.has(m[2]), 'Invalid or duplicate checksum row')
  assert.equal(files.get(m[2]), m[1], m[2])
  stated.add(m[2])
}
assert.equal(stated.size, files.size - 1, 'Unlisted file in delivery')
console.log('PASS', stated.size, 'files, SHA256SUMS', files.get('SHA256SUMS'))

async function checkPackage(dir: string, platform: string, version: string) {
  const config = await json(`${dir}preview-public.json`)
  assert.equal(config.mode, 'test')
  assert.equal(config.platform ?? 'win32-x64', platform)
  assert.equal(config.feed, '')
  const key = createPublicKey({ key: Buffer.from(config.publicKey, 'base64'), type: 'spki', format: 'der' })
  assert.equal(key.asymmetricKeyType, 'ed25519')
  const suffix = platform === 'win32-x64' ? 'win-x64.exe' : `${platform}.deb`
  const name = `Neko-Relay-Studio-${version}-${suffix}`,
    artifact = dir + name
  assert(files.has(artifact))
  const expected = {
    product: 'neko-relay-studio',
    platform,
    mode: 'test',
    version,
    name,
    sha256: files.get(artifact),
    size: (await lstat(path.join(root, artifact))).size,
  }
  for (const file of [`${dir}latest.json`, `${artifact}.update.json`]) {
    const { payload, signature } = await json(file)
    assert(verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64')), file)
    assert.deepEqual(JSON.parse(payload), expected)
  }
  assert.equal((await read(`${artifact}.sha256`)).trim(), `${expected.sha256}  ${name}`)
  return expected
}
async function checkSuite(
  prefix: string,
  matrix: { tests: Record<string, Record<string, unknown>> },
  suite: string,
  log: string,
  count: number
) {
  const test = matrix.tests[suite],
    file = prefix + log
  assert.equal(files.get(file), test.sha256)
  const tap = await read(file)
  for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const value = ['pass', 'tests'].includes(name) ? count : 0
    assert.equal(test[name], value, `${file} ${name}`)
    const values = [...tap.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, 'gm'))].map((m) => Number(m[1]))
    assert.deepEqual(values, [value], `${file} TAP ${name}`)
  }
  assert.equal(test.passed, true)
}
async function checkRepair(prefix: string) {
  const { attempts } = await json(`${prefix}repair/comparison.json`)
  assert.deepEqual(
    attempts.map((a: { status: string; validity: string }) => [a.status, a.validity]),
    [
      ['failed', 'superseded'],
      ['passed', 'valid'],
    ]
  )
  for (const [i, a] of attempts.entries()) {
    assert.deepEqual(
      a.screenshots.map((s: { width: number; height: number; status: string }) => [
        s.width,
        s.height,
        s.status,
      ]),
      [
        [1280, 800, 'passed'],
        [390, 844, i === 0 ? 'failed' : 'passed'],
      ]
    )
    assert.deepEqual(
      a.screenshots.map((s: { issues: string[] }) => s.issues),
      [[], i === 0 ? ['页面横向溢出 366px'] : []]
    )
    for (const shot of a.screenshots) {
      assert.match(shot.imageId, /^[a-f0-9]{64}$/)
      assert.equal(files.get(`${prefix}repair/${shot.file}`), shot.imageId)
    }
  }
}
async function checkWindows(
  dir: string,
  prefix: string,
  audit: {
    runtime: { files: number; treeSha256: string }
    installer: { name: string; sha256: string }
  } & Parameters<typeof verifyKitResult>[1]
) {
  const base = `${dir}portable/resources/app/`
  const names = [...files.keys()].filter((f) => f.startsWith(base))
  const tree = names.map((f) => `${f.slice(base.length)}\0${files.get(f)}`).sort()
  assert.equal(tree.length, audit.runtime.files)
  assert.equal(createHash('sha256').update(tree.join('\n')).digest('hex'), audit.runtime.treeSha256)
  assert.equal(
    files.get(`${base}frontend/dist/sprites/helium-idle.webp`),
    '3855c16770cbd1094fde3e0552dcec460b895f05c7d09acea8030bcf88a525c7'
  )
  assert.equal(
    files.get(`${base}frontend/dist/sprites/helium-atlas.webp`),
    'cacc2026366080efd6528219bd021ef20ccd839979b08ff85c08104a79e68e95'
  )
  assert.equal(
    files.get(`${base}backend/src/orchestration/phone.js`),
    'afa673857e4cc2593b9c65db22a12859f57a7c536a38b583dcacbcdbeaa7b5fb'
  )
  assert.equal(
    files.get(`${base}frontend/dist/assets/index-4fUQMjE4.js`),
    'e12349d60b2aa8ad8220ad7f0d68ea98dae890f2f82a06215e4ace2d93042785'
  )
  assert.equal((await json(`${base}package.json`)).version, current)
  const signing = await json(`${prefix}windows-signature.json`)
  assert.equal(signing.length, 2)
  assert.equal(signing[0].thumbprint, signing[1].thumbprint)
  assert.deepEqual(
    signing.map((s: { artifact: string }) => s.artifact).sort(),
    [dir + audit.installer.name, `${dir}portable/neko.exe`].sort()
  )
  for (const s of signing) {
    assert.equal(files.get(s.artifact), s.sha256)
    assert.equal(s.testOnly, true)
    assert.notEqual(s.status, 'Valid')
    assert.equal(s.timestamped, false)
    assert.equal(s.subject, 'CN=Neko Local Test - Not for Distribution')
  }
  for (const [version, filename] of [
    [baseline, 'installation-audit.json'],
    [previous, 'upgrade-361-audit.json'],
    ['3.0.1', 'upgrade-301-audit.json'],
    ['2.6.2', 'upgrade-262-audit.json'],
  ]) {
    const report = await json(dir + filename)
    assert.deepEqual(report.installer, audit.installer)
    assert.deepEqual(report.runtime, audit.runtime)
    const { steps, installs } = report.runs.upgrade
    assert.deepEqual(
      installs.map((s: { version: string }) => s.version),
      [version, current, version]
    )
    assert.deepEqual(installs[0], installs[2])
    assert.equal(installs[1].sha256, audit.installer.sha256)
    assert.deepEqual(
      steps.map((s: { phase: string; tasks: number; ledger: number }) => [s.phase, s.tasks, s.ledger]),
      [
        ['upgraded', 1, 1],
        ['delivered', 2, 3],
        ['restored', 1, 1],
        ['undone', 2, 3],
        ['rolled-back', 1, 1],
      ]
    )
    const [a, b, c, d, e] = steps.map((s: { fingerprint: string }) => s.fingerprint)
    assert.equal(a, c)
    assert.equal(a, e)
    assert.equal(b, d)
    assert.notEqual(a, b)
    for (const [mode, run] of Object.entries<{
      localRequests: number
      catalogs: number
      screenshots: { name: string; sha256: string; width: number; height: number }[]
    }>(report.runs)) {
      const folder = mode === 'upgrade' ? `upgrade_${version}` : mode
      assert.equal(run.localRequests, mode === 'adapter' ? 0 : 1)
      assert.equal(run.catalogs, run.localRequests)
      assert.equal(
        run.screenshots.length,
        { fresh: 12, adapter: 9, upgrade: version === '2.6.2' ? 9 : 14 }[mode]
      )
      const names = new Set()
      for (const shot of run.screenshots) {
        assert.equal(path.basename(shot.name), shot.name)
        assert(!names.has(shot.name))
        names.add(shot.name)
        await checkPng(`${prefix + folder}/${shot.name}`, shot.width, shot.height)
      }
    }
  }
  const zip = 'NekoCheck-3.6.2.zip'
  assert.equal(files.get(zip), '464484d51cee3308b5827c2d802e0eaa386c63d906cf47b12012a490ab919e42')
  assert.equal((await lstat(path.join(root, zip))).size, 355487132)
  const note = await read('Windows-Check.txt')
  assert(note.includes(zip) && note.includes(files.get(zip)))
  const source = 'offline-kit.json',
    second = 'offline-kit-repeat.json'
  for (const sample of [source, second]) await verifyKitResult(path.join(root, prefix, sample), audit)
  const firstRun = await json(prefix + source),
    secondRun = await json(prefix + second)
  assert.notEqual(firstRun.started, secondRun.started)
  for (const stage of ['fresh', 'clean-upgrade']) {
    assert.notEqual(firstRun.runs[stage].flow[0][3], secondRun.runs[stage].flow[0][3])
  }
  await checkRepair(`${prefix}repeat-`)
  assert.deepEqual(
    await json(`${prefix}repair/comparison.json`),
    await json(`${prefix}package-repair/comparison.json`)
  )
  assert.deepEqual(
    await json(`${prefix}repeat-repair/comparison.json`),
    await json(`${prefix}package-repair/comparison.json`)
  )
}
// Reconstruct the runtime tree from the per-file hashes checked inside the guest.
// The exact same source tree is expected on Windows and both Linux systems.
type RuntimeAudit = { files: number; treeSha256: string; web: number; traced: number }
async function checkLinuxFiles(directory: string, count: number, audit: RuntimeAudit | null) {
  const mapping = new Map()
  const root = './opt/neko-relay-studio/resources/app/'
  const tree = []
  let common = 0
  for (const line of (await read(`${directory}installation-files.sha256`)).trimEnd().split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) {2}(\.\/(?:opt|usr)\/.+)$/.exec(line)
    assert(match, 'Malformed installed file row')
    const [, hash, file] = match
    assert(!mapping.has(file) && !file.split('/').includes('..'))
    mapping.set(file, hash)
    if (!file.startsWith(root)) continue
    const relative = file.slice(root.length)
    tree.push(`${relative}\0${hash}`)
    if (audit && /^(?:frontend\/dist\/|backend\/src\/|desktop\/[^/]+\.(?:cjs|mjs)$)/.test(relative)) {
      assert.equal(files.get(`win32-x64/portable/resources/app/${relative}`), hash, relative)
      common++
    }
  }
  assert.equal(mapping.size, count)
  for (const sprite of ['helium-idle.webp', 'helium-atlas.webp']) {
    const name = `frontend/dist/sprites/${sprite}`
    assert.equal(mapping.get(root + name), files.get(`win32-x64/portable/resources/app/${name}`))
  }
  if (audit) {
    assert.equal(common, 214)
    assert.equal(tree.length, audit.files)
    assert.equal(createHash('sha256').update(tree.sort().join('\n')).digest('hex'), audit.treeSha256)
  }
}
async function checkLinux(dir: string, prefix: string, platform: string, audit: RuntimeAudit) {
  const old = `baselines/${platform}-${baseline}/`
  await checkPackage(old, platform, baseline)
  await checkLinuxFiles(old, 382, null)
  const patch = `baselines/${platform}-${previous}/`
  await checkPackage(patch, platform, previous)
  await checkLinuxFiles(patch, 383, null)
  assert.deepEqual(await json(`${dir}preview-public.json`), await json(`${patch}preview-public.json`))
  await checkLinuxFiles(dir, 383, audit)
  assert.deepEqual(await json(`${dir}preview-public.json`), await json(`${old}preview-public.json`))
  assert.match(audit.treeSha256, /^[0-9a-f]{64}$/)
  assert(audit.files > audit.web + audit.traced)
  const boot = await read(`${prefix}guest-final.log`)
  assert.match(boot, /PASS independent kernel, only loopback/)
  assert.match(boot, /PASS no system Node, npm, Git, Go, Rust/)
  assert.match(boot, /PASS packaged shell, PTY reattach and exit/)
  assert.deepEqual(
    [...boot.matchAll(/PASS dpkg ([0-9.]+),/g)].map((m) => m[1]),
    [current, baseline, current, baseline, current, previous, current, previous, current]
  )
  assert.equal((boot.match(/PASS dpkg 3\.6\.2, 383 installed files SHA-256/g) ?? []).length, 5)
  assert.equal((boot.match(/PASS dpkg 3\.6\.1, 383 installed files SHA-256/g) ?? []).length, 2)
  assert.equal((boot.match(/PASS dpkg 3\.6\.0, 382 installed files SHA-256/g) ?? []).length, 2)
  assert.equal((boot.match(/PASS selected installer matches package byte for byte/g) ?? []).length, 6)
  const originals = [...boot.matchAll(/PASS verified task (\{[^\n]+\})/g)].map((m) => JSON.parse(m[1]).hash)
  assert.equal(originals.length, 3)
  assert.equal(new Set(originals).size, 3)
  for (const hash of originals) assert.match(hash, /^[a-f0-9]{64}$/)
  const snapshots = [
    ...boot.matchAll(
      /PASS unchanged task, approval, ledger, memory, files and screenshots without replay ([a-f0-9]{64})/g
    ),
  ].map((m) => m[1])
  assert.deepEqual(snapshots, [originals[0], ...Array(4).fill(originals[1]), ...Array(4).fill(originals[2])])
  assert.match(boot, /NEKO_VM_VERIFIED\s+NEKO_GUEST_EXIT=0/)
}

async function checkAdditionalTests(prefix: string, os: string) {
  assert(os === 'windows' || os === 'linux-x64' || os === 'linux-arm64')
  const [cards, smoke, preview] = {
    windows: ['win-cards.log', 'win-smoke.log', 'preview-library.log'],
    'linux-x64': ['x64-cards.log', 'x64-smoke.log', 'x64-preview-final.log'],
    'linux-arm64': ['arm64-cards.log', 'arm64-smoke.log', 'arm64-preview.log'],
  }[os]
  const tests: [string, number][] = [[cards, 4]]
  if (os === 'windows') tests.push(['win-core-standard.log', 354])
  for (const [log, count] of tests) {
    const tap = await read(prefix + log)
    assert.doesNotMatch(tap, /^not ok /m)
    for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
      const counts = [...tap.matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, 'gm'))].map((m) => Number(m[1]))
      assert.deepEqual(counts, [key === 'tests' || key === 'pass' ? count : 0], log)
    }
  }
  const run = await read(prefix + smoke)
  assert.deepEqual(
    run.split(/\r?\n/).filter((s) => /^[a-zA-Z]+Test$/.test(s)),
    [
      'smokeTest',
      'orcaSmokeTest',
      'reliabilityTest',
      'teamTest',
      'protocolTest',
      'streamTest',
      'mediaTest',
      'libraryTest',
      'gitFlowTest',
      'extensionsTest',
      'skillsTest',
      'mcpTest',
    ]
  )
  assert.match(run, /PASS library HTTP[\s\S]+PASS MCP handshake/)
  assert.match(
    await read(prefix + preview),
    os === 'windows'
      ? /isolated Markdown upload, inspection and removal/
      : /PASS selected python3, local Markdown import/
  )
  const tools = await read(
    prefix +
      {
        windows: 'win-tools-verified.log',
        'linux-x64': 'x64-tools-verified.log',
        'linux-arm64': 'arm64-tools-crosscheck.log',
      }[os]
  )
  assert.match(tools, /^# pass 1\r?$/m)
  assert.match(tools, /^# fail 0\r?$/m)
  assert.match(tools, /PASS 10\.0\.\d+ 3\.6\.0 -> 3\.6\.2 -> 3\.6\.0/)
  assert.match(tools, /PASS full JS project/)
  assert.doesNotMatch(tools, /^not ok |error TS\d+:/m)
  await checkDesktopUi(prefix, os)
}

async function checkPng(name: string, width: number, height = 0) {
  assert(files.has(name), name)
  const png = await readFile(path.join(root, name))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), width, name)
  if (height) assert.equal(png.readUInt32BE(20), height, name)
  else assert(png.readUInt32BE(20) > 175, name)
  assert.equal(png.subarray(-8, -4).toString('ascii'), 'IEND')
}
async function checkDesktopUi(prefix: string, os: string) {
  const win = os === 'windows',
    arm = os === 'linux-arm64'
  const ui = win ? 'evidence/' : `${prefix}ui/`
  const log = async (name: string, expected: number) => {
    const file = win
      ? name === 'worker'
        ? 'evidence/network/win-ui-worker-wsl-final.log'
        : `${prefix}win-ui-${name}-final.log`
      : `${ui + (arm ? 'arm64' : 'x64')}-ui-${name}.log`
    const report = await read(file)
    assert.doesNotMatch(report, /^(?:FAIL|ERROR|Error:|AssertionError)/m)
    const skipped = report.match(/^SKIP .+$/gm) ?? []
    if (!win && name === 'roadmap' && skipped.length) {
      assert.deepEqual(skipped, ['SKIP WebGL context unavailable'])
    } else assert.deepEqual(skipped, [])
    assert.equal((report.match(/^PASS /gm) ?? []).length + skipped.length, expected, file)
    return report
  }
  const work = await log('workspace', 145)
  assert.match(work, /PASS late close keeps reopened gallery and resets unconfirmed selection/)
  assert.match(
    work,
    /PASS handoff summary mounted[\s\S]+PASS handoff draft entered[\s\S]+PASS SSE preserves summary/
  )
  assert.match(work, /PASS narrow form fits[\s\S]+PASS drag out of dialog preserves draft/)
  assert.match(
    await log('phone', 5),
    /PASS pair again without reloading, read-only grant and second revocation[\s\S]+PASS revoked while offline/
  )
  const worker = await log('worker', 2)
  assert.match(
    worker,
    /PASS window closed during execution, reopened with live stream, second approval, one invocation, one ledger entry/
  )
  assert.match(worker, /^CLEANUP browser session closed, worker exit 0\r?$/m)
  assert.match(await log('cards-ui', 13), /PASS 40 local HTTP replies, no other POSTs/)
  for (const name of win ? ['roadmap'] : ['roadmap', 'swiftshader']) {
    const road = await log(name, 34)
    assert.match(road, /^RENDER 1350 Helium visible cards 8\r?$/m)
    assert.match(road, /^RENDER 390 Helium visible cards [4-8]\r?$/m)
    assert.match(road, /^RENDER 1350 gallery portraits 7\r?$/m)
    assert.match(road, /^RENDER 390 gallery portraits 7\r?$/m)
    for (const width of [1350, 390])
      assert(road.includes(`PASS ${width} Helium avatar and all 8 gallery states, fallback and recovery`))
    assert.match(
      road,
      /PASS terminal 50000 lines[\s\S]+PASS finite scrollback,[\s\S]+PASS all 26 task bodies, no additional POST requests/
    )
    if (win || name === 'swiftshader')
      assert.match(road, /PASS context loss, fallback and search across WebGL and DOM/)
  }
  if (!win) {
    const run = await read(`${ui}runner.log`)
    assert.doesNotMatch(run, /^FAIL /m)
    for (const name of ['roadmap', 'cards-ui', 'phone', 'workspace', 'worker'])
      assert(run.includes(`PASS ${name}`))
    if (arm) assert.match(run, /NEKO_ARM_UI_PASS\s+NEKO_GUEST_EXIT=0/)
    assert(run.includes('PASS swiftshader'))
  }
  for (const kind of ['form', 'helium', 'cards', 'phone']) {
    for (const width of kind === 'phone' ? [390] : [390, 1350]) {
      const name = `${ui + kind}-${width}.png`
      await checkPng(name, width)
    }
  }
  console.log(
    'PASS',
    os,
    'desktop and narrow screens, 145 workspace checks, 26 submissions, 40 card replies, phone pairing, worker reconnect, WebGL recovery'
  )
}

const platforms = [
  ['win32-x64', 'windows', 'win-core-final.log', 'win-desktop.log'],
  ['linux-x64', 'linux-x64', 'x64-core.log', 'x64-desktop.log'],
  ['linux-arm64', 'linux-arm64', 'arm64-core.log', 'arm64-desktop.log'],
]
for (const [platform, os, core, desktop] of platforms) {
  const dir = `${platform}/`,
    prefix = `evidence/${os}/`
  const pkg = await checkPackage(dir, platform, current)
  const matrix = await json(`${dir}matrix.json`)
  assert.equal(matrix.target, platform)
  assert.equal(matrix.localValidation, 'passed')
  assert.equal(matrix.releaseApproved, false)
  assert.equal(matrix.package.channel, 'test')
  assert.equal(matrix.package.publisher, 'unverified')
  assert.equal(matrix.package.name, pkg.name)
  assert.equal(matrix.package.sha256, pkg.sha256)
  assert.equal(matrix.package.bytes, pkg.size)
  for (const entry of matrix.evidence) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/)
    assert.equal(files.get(prefix + entry.file), entry.sha256, entry.file)
  }
  await checkSuite(prefix, matrix, 'core', core, 354)
  const timing = /^# pytest repair reached merge approval in (\d+) ms \(emulated=(true|false)\)\r?$/m.exec(
    await read(prefix + core)
  )
  assert(timing, `Missing Python repair timing on ${platform}`)
  const emulated = platform === 'linux-arm64'
  assert.equal(timing[2], String(emulated))
  assert(Number(timing[1]) > 0 && Number(timing[1]) <= (emulated ? 240000 : 100000))
  await checkSuite(prefix, matrix, 'desktop', desktop, 23)
  await checkAdditionalTests(prefix, os)
  const audit = await json(`${dir}installation-audit.json`)
  if (os === 'windows') {
    assert.deepEqual(audit.installer, pkg)
    await checkWindows(dir, prefix, audit)
    await checkRepair(prefix)
    await checkRepair(`${prefix}package-`)
    const clicks = await read(`${prefix}click-1.log`)
    assert.equal((clicks.match(/^PASS /gm) ?? []).length, 96)
    assert.equal((clicks.match(/^Electron 45\.7\.0 on win32 x64 from cold start/gm) ?? []).length, 8)
    assert.equal(clicks.split('SUMMARY viewports=12 unexpected=0').length - 1, 8)
    assert.doesNotMatch(clicks, /^(FAIL|ERROR|Script error)/m)
    assert.deepEqual(
      [...clicks.matchAll(/^SCALE ([0-9.]+)$/gm)].map((m) => m[1]),
      ['1', '1.25', '1.5', '2', '1', '1.25', '1.5', '2']
    )
    assert.match(
      await read(`${prefix}preview-library.log`),
      /PASS final launcher, isolated 3\.6\.2 user data/
    )
    assert.match(
      await read(`${prefix}win-vault.log`),
      /PASS win32 encrypted fixture[\s\S]+PASS win32 cold start/
    )
    assert.match(await read(`${prefix}win-adapter.log`), /PASS packaged Go and Rust, 2 passed and 1 ignored/)
    console.log('PASS four Windows upgrade baselines, two isolated ZIP runs and 96 repeat clicks')
  } else {
    await checkLinux(dir, prefix, platform, audit)
    await checkRepair(prefix)
    const vaultFile = os === 'linux-x64' ? 'x64-package.log' : 'arm64-vault.log'
    assert.match(
      await read(prefix + vaultFile),
      /PASS gnome_libsecret encrypted fixture[\s\S]+PASS gnome_libsecret cold start[\s\S]+PASS basic_text refused/
    )
    assert.match(
      await read(prefix + (os === 'linux-x64' ? 'x64-project.log' : 'arm64-project.log')),
      /PASS native project delivered and separately re-tested/
    )
  }
  console.log(
    'PASS',
    platform,
    'test manifests, installation, version round trip, project repair, 354 core, 23 desktop, 4 cards, 12 smoke groups'
  )
}
const net = 'evidence/network/'
const power = await read(`${net}power1.log`)
const hashes = [...power.matchAll(/PASS (?:reconnect|recover) matching task and ledger ([a-f0-9]{64})/g)].map(
  (m) => m[1]
)
assert.equal(hashes.length, 2)
assert.equal(hashes[0], hashes[1])
assert.equal((power.match(/NEKO_GUEST_EXIT=0/g) ?? []).length, 3)
assert.match(
  power,
  /PASS client OS powered off[\s\S]+PASS finished while client powered off[\s\S]+NEKO_POWER_LAB_OK/
)
assert.match(await read(`${net}tsfull1.log`), /NEKO_NETWORK_LAB_OK/)
assert.match(await read(`${net}lab-ssh.log`), /PASS worker and all three OpenSSH clients exited/)
assert.match(
  await read(`${net}lab-webhooks.log`),
  /PASS six HTTPS formats, 12 accepted, 6 negative cases, 18 unique deliveries/
)
assert.match(
  await read(`${net}lab-pwa.log`),
  /PASS fresh read-only pairing without reload[\s\S]*PASS cold standalone relaunch/
)
console.log('PASS offline network and PWA evidence. Only a local preview, no release authorization.')
