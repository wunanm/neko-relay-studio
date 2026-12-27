// A browser-level check, with no PWA installation, shortcuts or user profile.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { phoneFixture } from './phoneChatFixture.mts'
import { exercisePhone } from './phoneChatChecks.mts'

const browsers = [chromium.executablePath()]
if (process.platform === 'win32') {
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (root)
      browsers.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      )
  }
}
const executablePath = browsers.find((file) => existsSync(file))
assert.ok(executablePath, 'No local Playwright Chromium, Chrome or Edge browser found')
const folder = await mkdtemp(path.join(os.tmpdir(), 'neko-phone-check-'))
let context: import('playwright-core').BrowserContext | undefined,
  lab: Awaited<ReturnType<typeof phoneFixture>> | undefined
try {
  lab = await phoneFixture(folder)
  context = await chromium.launchPersistentContext(path.join(folder, 'browser'), {
    executablePath,
    headless: true,
    chromiumSandbox: true,
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    args: [...lab.args, '--no-default-browser-check', '--disable-sync', '--disable-background-networking'],
  })
  const page = context.pages()[0] ?? (await context.newPage())
  page.setDefaultTimeout(16000)
  await page.goto(lab.link.url)
  await page.waitForFunction(() => navigator.serviceWorker?.controller)
  assert.equal(await page.evaluate(() => isSecureContext), true)
  assert.equal(await page.evaluate(() => matchMedia('(display-mode: standalone)').matches), false)
  console.log(
    'PASS headless browser',
    context.browser()?.version(),
    'on a session-pinned loopback HTTPS origin'
  )
  await exercisePhone(page, lab)
} finally {
  try {
    await context?.close()
  } finally {
    await lab?.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
