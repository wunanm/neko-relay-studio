// Real PWA installation affects desktop shortcuts. Only run in a disposable Linux
// home with an isolated X server and loopback networking.
import { strict as assert } from 'node:assert'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { phoneFixture } from './phoneChatFixture.mts'
import { exercisePhone } from './phoneChatChecks.mts'

const env = process.env
assert.equal(process.platform, 'linux')
assert(process.getuid && env.HOME)
assert.notEqual(process.getuid(), 0)
assert.match(env.HOME, /^\/tmp\/neko-pwa-[a-zA-Z0-9]+$/)
assert.equal(await realpath(env.HOME), env.HOME)
for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR']) {
  const folder = env[key]
  assert(folder)
  assert.equal(path.dirname(await realpath(folder)), env.HOME)
}
assert.deepEqual((await readdir('/sys/class/net')).sort(), ['lab0', 'lo'])
const folder = await mkdtemp(path.join(env.HOME, 'profile-'))
let context: import('playwright-core').BrowserContext | undefined,
  lab: Awaited<ReturnType<typeof phoneFixture>> | undefined
try {
  lab = await phoneFixture(folder)
  const { desk, link, title, team, advance, args } = lab
  const start = () =>
    chromium.launchPersistentContext(path.join(folder, 'chromium'), {
      headless: false,
      chromiumSandbox: true,
      viewport: null,
      args,
    })
  const manifestId = `${link.url}/`
  context = await start()
  console.log('Chromium', context.browser()?.version())
  const browserSession = () => {
    const browser = context?.browser()
    assert(browser)
    return browser.newBrowserCDPSession()
  }
  let session = await browserSession()
  const main = context.pages()[0]
  await main.goto(manifestId)
  await main.waitForFunction(() => navigator.serviceWorker?.controller)
  const client = await context.newCDPSession(main)
  const install = await client.send('Page.getInstallabilityErrors')
  assert.deepEqual(install.installabilityErrors, [])
  assert.equal(await main.evaluate(() => isSecureContext), true)
  await session.send('PWA.install', { manifestId, installUrlOrBundleUrl: manifestId })
  await session.send('PWA.changeAppUserSettings', { manifestId, displayMode: 'standalone' })
  console.log('PASS secure context, no installability errors and PWA.install')
  const launch = async () => {
    assert(context)
    const opened = context.waitForEvent('page', { timeout: 30000 })
    const { targetId } = await session.send('PWA.launch', { manifestId })
    assert.ok(targetId)
    const page = await opened
    await page.waitForURL(manifestId)
    await page.waitForLoadState('domcontentloaded')
    assert.equal(await page.evaluate(() => navigator.onLine), true)
    await page.waitForSelector('#code')
    await page.waitForFunction(() => matchMedia('(display-mode: standalone)').matches, undefined, {
      timeout: 8000,
    })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('nekoProof')), null)
    assert.equal(await page.evaluate(() => localStorage.length), 0)
    return page
  }
  const app = await launch()
  const previous = await exercisePhone(app, lab)
  // Use the gate's injectable clock. Never change the system clock.
  const expired = await desk({ action: 'renew' })
  advance(181000)
  const rejection = app.waitForResponse((r) => new URL(r.url()).pathname === '/pair')
  await app.locator('#code').fill(expired.code ?? '')
  await app.locator('#code').press('Enter')
  assert.equal((await rejection).status(), 410)
  assert.equal((await desk({ action: 'status' })).devices.length, 0)
  await app.waitForSelector('#pair button:enabled')
  const pending = await desk({ action: 'renew' })
  await app.locator('#code').fill(pending.code ?? '')
  await app.locator('#code').press('Enter')
  await app.waitForSelector('#wait')
  const {
    devices: [late],
  } = await desk({ action: 'status' })
  advance(121000)
  assert(late.check)
  await assert.rejects(
    desk({
      action: 'allow',
      id: late.id,
      check: late.check,
      approve: true,
      write: false,
      chat: false,
      member: null,
      amend: false,
    }),
    /失效/
  )
  await app.waitForSelector('#pair button:enabled')
  assert.equal(await app.evaluate(() => sessionStorage.getItem('nekoProof')), null)
  assert.equal(team.work.length, 1)
  assert.equal(team.calls.length, 6)
  console.log(
    'PASS expired pairing code and late desktop confirmation refused using the injected verification clock'
  )
  const renewed = await desk({ action: 'renew' })
  await app.locator('#code').fill(renewed.code ?? '')
  await app.locator('#code').press('Enter')
  await app.waitForFunction(() => document.querySelector('#check')?.textContent?.length === 6)
  const {
    devices: [newDevice],
  } = await desk({ action: 'status' })
  assert.notEqual(newDevice.id, previous)
  assert.equal(newDevice.check, await app.locator('#check').textContent())
  assert(newDevice.check)
  await desk({
    action: 'allow',
    id: newDevice.id,
    check: newDevice.check,
    approve: false,
    write: false,
    chat: false,
    member: null,
    amend: false,
  })
  await app.waitForSelector('#work')
  assert.equal(await app.locator('#approval button.primary').count(), 0)
  assert.equal(team.work.length, 1)
  assert.equal(team.calls.length, 6)
  console.log('PASS fresh read-only pairing without reload')
  await app.close()
  await context.close()
  context = await start()
  session = await browserSession()
  const second = await launch()
  assert.equal((await second.locator('body').innerText()).includes(title), false)
  await desk({ action: 'revoke', id: newDevice.id })
  await session.send('PWA.uninstall', { manifestId })
  if (!second.isClosed()) await second.waitForEvent('close', { timeout: 10000 })
  assert.equal(team.work.length, 1)
  assert.equal(team.calls.length, 6)
  await assert.rejects(
    session.send('PWA.launch', { manifestId }),
    /not installed|not found|no app|Protocol error \(PWA\.launch\): Failed to launch https:\/\/127\.0\.0\.1:\d+\/$/i
  )
  console.log('PASS cold standalone relaunch, no retained task or pairing, uninstall, launch refused')
} finally {
  await context?.close()
  await lab?.close()
  await rm(folder, { recursive: true, force: true })
}
