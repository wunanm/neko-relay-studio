import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

type PhoneRequests = { streams: { id: string; last?: string }[]; sent: string[]; approved: number }
type PhoneMessage = {
  id: string
  kind: string
  quote?: string
  text: string
  relay?: { kind: string; root: string }
}
type Lab = Awaited<ReturnType<typeof import('./phoneChatFixture.mts').phoneFixture>>
const shell = ['/', '/phone.css', '/phone.js', '/phone.svg', '/phone.webmanifest']
const viewport = { width: 390, height: 844 }
const visible = (page: import('playwright-core').Page, selector: string, text: string | RegExp) =>
  page.locator(selector).filter({ hasText: text }).first().waitFor()
const tab = (page: import('playwright-core').Page, name: string) =>
  page.locator(`[data-page="${name}"]`).click()
const feed = (page: import('playwright-core').Page, text: string) => visible(page, '#feed [data-id]', text)

async function fit(page: import('playwright-core').Page, step: string, expectedWidth = viewport.width) {
  const metrics = await page.evaluate((step) => {
    const root = document.documentElement
    const unexpected = [...document.querySelectorAll('[hidden]')]
      .filter((node) => node.getClientRects().length)
      .map((node) => node.id || node.tagName)
    const bounds = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const chatLayout = []
    if (bounds('#channelView')?.height) {
      const nav = bounds('nav')
      if (!nav) throw Error('Missing mobile navigation')
      for (const selector of ['#chatTitle', '#feed', '#chatSend']) {
        const rect = bounds(selector)
        if (rect?.height && (rect.top < -1 || rect.bottom > nav.top + 1)) chatLayout.push(selector)
      }
      if (Math.abs(nav.bottom - window.innerHeight) > 1) chatLayout.push('nav')
      const focusByStep: Record<string, string> = {
        streaming: '.chat-live',
        decision: '.chat-question',
        delivery: '.chat-delivery',
      }
      const focus = focusByStep[step]
      if (focus) {
        const rect = bounds(focus)
        const feed = bounds('#feed')
        if (!rect || !feed || rect.bottom > feed.bottom + 1 || rect.bottom < feed.top) chatLayout.push(focus)
      }
    }
    const overflow = [...document.querySelectorAll('button,input,select,textarea,dialog[open]')]
      .filter((node) => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && (rect.left < -1 || rect.right > root.clientWidth + 1)
      })
      .map((node) => node.id || node.tagName)
    return {
      viewport: window.innerWidth,
      width: root.clientWidth,
      scroll: Math.max(root.scrollWidth, document.body.scrollWidth),
      overflow,
      unexpected,
      chatLayout,
    }
  }, step)
  if (step !== 'pairing' && process.argv.includes('--screenshots')) {
    const name = step.replaceAll(' ', '-')
    const folder =
      process.env.NEKO_VERIFY_SHOTS ?? fileURLToPath(new URL('../build/phone-chat-qa/', import.meta.url))
    const path = join(folder, `${name}.png`)
    await page.screenshot({ path, animations: 'disabled' })
  }
  assert.equal(metrics.viewport, expectedWidth, step)
  assert.ok(metrics.scroll <= metrics.width + 1, `${step}: ${metrics.scroll}px`)
  assert.deepEqual(metrics.overflow, [], step)
  assert.deepEqual(metrics.unexpected, [], `${step}: hidden controls are visible`)
  assert.deepEqual(metrics.chatLayout, [], `${step}: clipped chat content`)
}
async function pair(
  page: import('playwright-core').Page,
  lab: Lab,
  code: string,
  rights: Partial<import('../../frontend/src/types/phone.js').PhoneRights>
) {
  await page.locator('#code').fill(code)
  await page.locator('#code').press('Enter')
  await visible(page, '#check', /^\d{6}$/)
  const check = await page.locator('#check').textContent()
  const { devices } = await lab.desk({ action: 'status' })
  const device = devices.find((entry) => entry.check === check)
  assert.ok(device)
  await fit(page, 'pairing')
  assert(check)
  await lab.desk({
    action: 'allow',
    id: device.id,
    check,
    chat: false,
    approve: false,
    write: false,
    amend: false,
    member: null,
    ...rights,
  })
  await page.waitForSelector('#work')
  return device.id
}
const tile = (id: string) => `#channels button[data-id="${id}"]`
async function open(page: import('playwright-core').Page, channel: { id: string }) {
  await tab(page, 'chat')
  if (await page.locator('#channelBack').isVisible()) await page.locator('#channelBack').click()
  await page.locator(tile(channel.id)).click()
  await page.waitForSelector('#chatTitle')
}
async function waitForMessage(lab: Lab, channel: { id: string }, text: string) {
  const until = Date.now() + 10000
  do {
    const { messages } = await lab.room(channel)
    if (messages.some((row: PhoneMessage) => row.text === text)) return
    await delay(70)
  } while (Date.now() < until)
  assert.fail(`desktop did not receive ${text}`)
}
async function send(page: import('playwright-core').Page, text: string, target?: string) {
  if (target !== undefined) await page.locator('#chatTarget').selectOption(target)
  await page.locator('#chatText').fill(text)
  await page.locator('#chatSend').click()
}
async function disconnected(page: import('playwright-core').Page, lab: Lab) {
  await page.waitForSelector('#pair button:enabled')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('nekoProof')), null)
  const body = await page.locator('body').textContent()
  for (const text of [lab.title, lab.group.title, '电脑群留言', '私聊验收'])
    assert(body && !body.includes(text))
}
async function portrait(page: import('playwright-core').Page, parent: string, key: string) {
  const image = page.locator(`${parent} .portrait[data-avatar="${key}"] img`).first()
  await image.waitFor({ state: 'visible' })
  const result = await image.evaluate((node) => {
    if (!(node instanceof HTMLImageElement) || !node.parentElement) throw Error('Missing avatar')
    const frame = node.parentElement.getBoundingClientRect()
    const rect = node.getBoundingClientRect()
    return {
      source: new URL(node.src).pathname,
      loaded: node.complete && node.naturalWidth > 0 && node.naturalHeight > 0,
      square: frame.width > 0 && Math.abs(frame.width - frame.height) < 1,
      atlas:
        Math.abs(rect.width - frame.width * 3) < 8 &&
        Math.abs(rect.right - frame.right) < 3 &&
        Math.abs(rect.bottom - frame.bottom) < 3,
    }
  })
  assert.deepEqual(result, {
    source: `/portraits/${key}.webp`,
    loaded: true,
    square: true,
    atlas: key === 'fish',
  })
}

async function checkChannelArt(page: import('playwright-core').Page, lab: Lab) {
  await portrait(page, tile(lab.direct.id), 'fish')
  await portrait(page, tile(lab.group.id), 'gpt')
  await portrait(page, tile(lab.group.id), 'fish')
  await page.setViewportSize({ width: 320, height: 640 })
  await fit(page, 'narrow channels', 320)
  await page.setViewportSize(viewport)
  console.log('PASS desktop artwork on phone, group stack and direct portrait at 320 and 390px')
}

async function checkPhoneShell(page: import('playwright-core').Page) {
  const report = await page.evaluate(async () => {
    const scripts = Array.from(document.scripts, (entry) => new URL(entry.src).pathname)
    const denied = await Promise.all(
      [
        '/phoneTask.js',
        '/phoneChat.js',
        '/phoneStream.js',
        '/assets/index.js',
        '/index.html',
        '/phone.js?unlisted',
      ].map(async (file) => (await fetch(file)).status)
    )
    return { scripts, denied }
  })
  assert.deepEqual(report.scripts, ['/phone.js'])
  assert.deepEqual(report.denied, Array(6).fill(404))
  const alerts = page.getByRole('button', { name: '通知', exact: true })
  await alerts.focus()
  await alerts.press('Enter')
  const dialog = page.getByRole('dialog', { name: '任务通知' })
  await dialog.waitFor()
  assert.ok(await dialog.locator('#notes p').count())
  await fit(page, 'notifications')
  assert.equal(await alerts.textContent(), '通知')
  assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.id === 'alerts')
  await alerts.press('Enter')
  await dialog.locator('#back').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.id === 'alerts')
  console.log('PASS isolated phone bundle, notification keyboard access, dismiss and return focus')
}
async function readOnly(page: import('playwright-core').Page, lab: Lab) {
  const device = await pair(page, lab, lab.link.code, {})
  await checkPhoneShell(page)
  await tab(page, 'chat')
  await page.waitForSelector(tile(lab.group.id))
  assert.equal(await page.locator('#channels button[data-id]').first().getAttribute('data-id'), lab.group.id)
  assert.equal(await page.locator(tile(lab.group.id)).getAttribute('data-pin'), 'true')
  assert.equal(await page.locator(tile(lab.hidden.id)).count(), 0)
  await checkChannelArt(page, lab)
  await fit(page, 'shared channels')
  await open(page, lab.group)
  await page.waitForSelector('#chatReadOnly')
  assert.equal(await page.locator('#chatForm').isVisible(), false)
  // Exercise the server's check with the paired session, even though the UI
  // provides no send control. Session proof never leaves the browser.
  const denied = await page.evaluate(
    async ({ id, revision }) => {
      const result = await fetch('/message', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Neko-Device': sessionStorage.getItem('nekoProof') ?? '',
        },
        body: JSON.stringify({ channelId: id, revision, key: crypto.randomUUID(), message: '不应出现' }),
      })
      return result.status
    },
    { id: lab.group.id, revision: lab.group.revision }
  )
  assert.equal(denied, 403)
  assert(!(await lab.room(lab.group)).messages.some((message: PhoneMessage) => message.text === '不应出现'))
  await lab.post(lab.group, '电脑群留言')
  await feed(page, '电脑群留言')
  await tab(page, 'approval')
  await visible(page, '#approval', '待确认计划')
  assert.equal(await page.locator('#approval button').count(), 0)
  await lab.desk({ action: 'revoke', id: device })
  await disconnected(page, lab)
  console.log('PASS scoped read-only channels, pinned order, blocked message and plan, live revocation')
}
async function groupChat(page: import('playwright-core').Page, lab: Lab, requests: PhoneRequests) {
  const context = page.context()
  await open(page, lab.group)
  await feed(page, '电脑群留言')
  assert.equal(await page.locator('#chatTarget').inputValue(), 'codex')
  await visible(page, '#chatHint', '可能计费')
  assert.equal(await page.locator('#chatText').getAttribute('maxlength'), '32000')
  await lab.post(lab.group, '**只读代码** <img src=x> `let ready=true`')
  await visible(page, '#feed .nd-text strong', '只读代码')
  await visible(page, '#feed .nd-text code', 'let ready=true')
  assert.equal(await page.locator('#feed .nd-text img').count(), 0)
  const long = `长消息 ${'test'.repeat(80)}`
  await lab.post(lab.group, long)
  await feed(page, long)
  await fit(page, 'long unbroken group message')
  for (const [width, height] of [
    [320, 450],
    [360, 740],
    [430, 932],
    [560, 600],
    [740, 360],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height })
    await fit(page, `chat ${width}x${height}`, width)
    const sizes = await page.evaluate(() => {
      const bounds = (id: string) => {
        const node = document.getElementById(id)
        if (!node) throw Error(`Missing ${id}`)
        return node.getBoundingClientRect()
      }
      return {
        feed: bounds('feed').height,
        form: bounds('chatForm').bottom,
        send: bounds('chatSend').bottom,
        target: bounds('chatTarget').height,
      }
    })
    assert.ok(sizes.feed >= 44 && sizes.target >= 44 && sizes.send <= sizes.form + 1, JSON.stringify(sizes))
  }
  await page.setViewportSize(viewport)
  await send(page, '手机群留言', '')
  await waitForMessage(lab, lab.group, '手机群留言')
  await feed(page, '手机群留言')
  assert.deepEqual(lab.team.calls, [])
  await send(page, '手机流式验收', 'codex')
  await visible(page, '.chat-live', '正在逐段回复')
  await portrait(page, '.chat-live', 'gpt')
  await fit(page, 'streaming')
  const previous = requests.streams.length
  const submitted = [...requests.sent]
  await context.setOffline(true)
  await visible(page, '#offline.retained', '只可查看')
  await feed(page, '手机群留言')
  await visible(page, '#chatHint', '不会自动发送')
  assert.equal(await page.locator('#chatRun').isVisible(), false)
  assert.equal(await page.locator('#chatText').isEditable(), false)
  assert.equal(await page.locator('#chatSend').isDisabled(), true)
  assert.equal(await page.locator('#chatTarget').isDisabled(), true)
  await page.locator('#chatText').press('Control+Enter')
  await page.locator('#chatForm').evaluate((el) => (el as HTMLFormElement).requestSubmit())
  assert.deepEqual(requests.sent, submitted)
  await fit(page, 'read only offline chat')
  lab.team.release()
  await waitForMessage(lab, lab.group, '分段回复已抵达，喵~')
  await lab.post(lab.group, '离线期间新增消息')
  await context.setOffline(false)
  await page.waitForSelector('#offline', { state: 'hidden' })
  await feed(page, '分段回复已抵达，喵~')
  await feed(page, '离线期间新增消息')
  assert.deepEqual(requests.sent, submitted)
  assert.equal(await page.locator('#feed [data-id]').filter({ hasText: '手机流式验收' }).count(), 1)
  const resumed = requests.streams.slice(previous).some((row) => row.id === lab.group.id && row.last)
  assert.ok(resumed, 'channel did not resume from Last-Event-ID')
  assert.equal(requests.sent.filter((text) => text === '手机流式验收').length, 1)
  assert.deepEqual(lab.team.calls, ['codex'])
  console.log('PASS bidirectional group messages, streamed partial, offline delta recovery, single dispatch')
}
async function directAndRelay(page: import('playwright-core').Page, lab: Lab) {
  await open(page, lab.direct)
  await lab.post(lab.direct, '电脑私聊验收')
  await feed(page, '电脑私聊已收到')
  assert.equal(await page.locator('#chatText').getAttribute('aria-label'), '私聊消息')
  await send(page, '手机私聊验收')
  await feed(page, '手机私聊已收到')
  await waitForMessage(lab, lab.direct, '手机私聊验收')
  await portrait(page, '#chatPortrait', 'fish')
  await portrait(page, '#feed .chat-line:not(.mine)', 'fish')
  assert.equal(await page.locator('#feed .mine .portrait').count(), 0)
  await fit(page, 'direct chat')
  await open(page, lab.group)
  await feed(page, '手机群留言')
  assert.doesNotMatch((await page.locator('#feed').textContent()) ?? '', /私聊验收/)
  await page.locator('#chatTarget').selectOption('codex')
  await page.locator('#chatRelay').check()
  await page.locator('#chatPeers input[value=dsh]').check()
  await page.locator('#chatLimit').selectOption('2')
  await fit(page, 'relay settings')
  await send(page, '手机接力验收')
  await page.locator('#yes').click()
  await visible(page, '.chat-question', '选哪种上线次序')
  await portrait(page, '#feed .chat-line:not(.mine)', 'gpt')
  await portrait(page, '#feed .chat-line:not(.mine)', 'fish')
  await fit(page, 'decision')
  const waiting = (await lab.room(lab.group)).messages.at(-1).relay
  assert.equal(waiting.kind, 'decision')
  assert.equal(waiting.calls, 2)
  await page.locator('.chat-question button').filter({ hasText: '自己填写' }).click()
  const cancel = page.getByRole('button', { name: '取消答复' })
  const draft = '先试运行，等测试通过再发布'
  await page.locator('#chatText').fill(draft)
  await page.context().setOffline(true)
  await page.waitForSelector('#offline.retained')
  assert.equal(await cancel.isDisabled(), true)
  await cancel.evaluate((button) => (button as HTMLButtonElement).click())
  assert.equal(await page.locator('#chatText').inputValue(), draft)
  await fit(page, 'offline decision')
  await page.context().setOffline(false)
  await page.waitForSelector('#chatReply button:enabled')
  assert.equal(await page.locator('#chatText').inputValue(), draft)
  await cancel.click()
  assert.equal(await page.locator('#chatText').inputValue(), '')
  console.log('PASS offline decision stays read-only, reconnect retains custom text and restores cancel')
  await page.locator('.chat-question button').filter({ hasText: '先试运行' }).click()
  assert.match(await page.locator('#chatText').inputValue(), /先试运行/)
  await page.locator('#chatSend').click()
  await page.locator('#yes').click()
  await feed(page, '已按拍板处理')
  const { messages, receipts } = await lab.room(lab.group)
  const decision = messages.find((message: PhoneMessage) => message.relay?.kind === 'decision')
  assert.equal(decision.relay.root, waiting.root)
  // The ledger includes the independently confirmed continuation.
  assert.equal(decision.relay.calls, 3)
  assert.equal(
    messages.filter(
      (message: PhoneMessage) => message.kind === 'resume' && message.quote === decision.relay.root
    ).length,
    1
  )
  assert.equal(receipts.length, 4)
  assert(receipts.every((receipt: { phase: string }) => receipt.phase === 'usage_recorded'))
  assert.deepEqual(lab.team.calls.slice(0, 5), ['codex', 'dsh', 'dsh', 'codex', 'dsh'])
  assert.equal(lab.team.calls.length, 6)
  console.log('PASS bidirectional direct chat, bounded relay, decision reply and metered desktop receipts')
}
async function manualTransfer(page: import('playwright-core').Page, lab: Lab) {
  const before = lab.team.calls.length
  const quote = '分段回复已抵达，喵~'
  const instruction = '只复核这条结论'
  const message = ['原回复（仅作参考）', quote, '交接要求', instruction].join('\n\n')
  await page.locator('#feed .chat-line').filter({ hasText: quote }).locator('.chat-transfer').click()
  await visible(page, '#chatReply', '交接')
  assert.equal(await page.locator('#chatTarget').inputValue(), '')
  await page.locator('#chatText').fill(instruction)
  assert.equal(await page.locator('#chatSend').isDisabled(), true)
  assert.equal(await page.locator('#chatTarget option[value=codex]').count(), 0)
  assert.equal(await page.locator('#chatText').getAttribute('aria-label'), '交接要求')
  await page.locator('#chatTarget').selectOption('dsh')
  await fit(page, 'handoff')
  await page.locator('#chatSend').click()
  await page.waitForSelector('#confirm[open]')
  const preview = await page.locator('#confirm p').textContent()
  assert(preview)
  assert.ok(preview.includes(message))
  assert.doesNotMatch(preview, /私聊|离线期间|电脑群留言/)
  await page.locator('#no').click()
  assert.equal(lab.team.calls.length, before)
  await page.locator('#chatSend').click()
  await page.locator('#yes').click()
  await waitForMessage(lab, lab.group, instruction)
  const rows = (await lab.room(lab.group)).messages
  const saved = rows.find((row: PhoneMessage) => row.text === instruction)
  assert.equal(saved.kind, 'handoff')
  assert.equal(saved.quote, rows.find((row: PhoneMessage) => row.text === quote).id)
  assert.equal(saved.target, 'dsh')
  await visible(page, '#feed .mine .quote-text', quote)
  await feed(page, '已收到消息')
  assert.deepEqual(lab.team.calls.slice(before), ['dsh'])
  console.log(
    'PASS mobile handoff requires another recipient, previews only the selected reply and never dispatches on cancel'
  )
}
async function approvals(page: import('playwright-core').Page, lab: Lab, requests: PhoneRequests) {
  const callsBeforeApproval = [...lab.team.calls]
  const context = page.context()
  await tab(page, 'approval')
  await visible(page, '#approval .step strong', '小龙')
  await page.locator('#approval button.primary').click()
  await page.waitForSelector('#confirm[open]')
  await fit(page, 'pending plan')
  await context.setOffline(true)
  await visible(page, '#offline.retained', '只可查看')
  await visible(page, '#approval .step strong', '小龙')
  assert.equal(await page.locator('#approval button.primary').isDisabled(), true)
  assert.equal(await page.locator('#work button:enabled, #work select:enabled').count(), 0)
  assert.equal(await page.locator('#confirm').isVisible(), false)
  await page.reload()
  await page.waitForSelector('#offline')
  assert.equal(await page.locator('#work').isVisible(), false)
  assert.equal(await page.locator('#feed,#work option,#notes p,#confirm p:not(:empty)').count(), 0)
  const body = await page.locator('body').textContent()
  for (const value of [lab.title, lab.group.title, '手机群留言']) assert(body && !body.includes(value))
  assert.equal(await lab.status(), 'awaiting_approval')
  assert.equal(lab.team.work.length, 0)
  const cached = await page.evaluate(async () =>
    (
      await Promise.all(
        (
          await caches.keys()
        ).map(async (name) =>
          (await (await caches.open(name)).keys()).map((request) => new URL(request.url).pathname)
        )
      )
    )
      .flat()
      .sort()
  )
  assert.deepEqual(cached, shell)
  assert.equal(requests.approved, 0)
  await context.setOffline(false)
  await page.waitForSelector('#work')
  await tab(page, 'approval')
  await visible(page, '#approval', '待确认计划')
  assert.equal(await page.locator('#confirm').isVisible(), false)
  await page.locator('#approval button.primary').click()
  await page.locator('#yes').click()
  await page.waitForFunction(() => document.querySelector('#approval')?.textContent?.includes('候选摘要'))
  await tab(page, 'diff')
  await visible(page, '#diff', 'home.mjs')
  assert.match((await page.locator('#diff').textContent()) ?? '', /export default 1;[\s\S]*export default 2;/)
  await fit(page, 'diff')
  assert.equal(await lab.content(), 'export default 1;')
  await tab(page, 'approval')
  await fit(page, 'candidate')
  await page.locator('#approval button.primary').click()
  await page.locator('#yes').click()
  await page.waitForFunction(() => document.querySelector('#approval')?.textContent?.includes('已完成'))
  assert.equal(await lab.status(), 'completed')
  assert.match(await lab.content(), /export default 2;/)
  assert.deepEqual(lab.team.work, ['codex'])
  assert.equal(requests.approved, 2)
  await open(page, lab.group)
  await page.waitForSelector('.chat-delivery')
  await fit(page, 'delivery')
  assert.deepEqual(lab.team.calls, callsBeforeApproval)
  console.log(
    'PASS offline shell only, dismissed plan, no replay, explicit plan and write, diff and delivery'
  )
}
async function withdrawDuringHandoff(page: import('playwright-core').Page, lab: Lab) {
  const calls = [...lab.team.calls]
  const { messages } = await lab.room(lab.group)
  const parent = messages.find((row: PhoneMessage) => row.kind === 'handoff' && row.text === '只复核这条结论')
  const source = messages.find((row: PhoneMessage) => row.kind === 'reply' && row.quote === parent.id)
  await page.locator(`#feed [data-id="${source.id}"] .chat-transfer`).click()
  await page.locator('#chatTarget').selectOption('codex')
  const text = '保留未发送要求'
  await page.locator('#chatText').fill(text)
  await page.locator('#chatSend').click()
  await page.waitForSelector('#confirm[open]')
  await lab.room(lab.group, { action: 'withdraw', key: parent.id, revision: lab.group.revision })
  await page.waitForSelector('#confirm[open]', { state: 'detached' })
  await page.waitForSelector('#chatReply', { state: 'detached' })
  assert.equal(await page.locator('#chatText').inputValue(), text)
  assert.equal(await page.locator('#chatTarget').inputValue(), '')
  assert.deepEqual(lab.team.calls, calls)
  console.log(
    'PASS withdrawn source dismisses the pending handoff without dispatch or losing typed instructions'
  )
}
async function verifyLostReceipt(page: import('playwright-core').Page, lab: Lab, original: string) {
  // Drop one successful response after the real server accepts the request.
  // Install before React captures fetch and keep the phone's paired tab.
  await page.addInitScript(() => {
    const send = window.fetch.bind(window)
    let drop = true
    window.fetch = async (url, init) => {
      const response = await send(url, init)
      if (drop && url === '/request' && response.ok) {
        drop = false
        const { id } = await response.clone().json()
        if (id) document.documentElement.dataset.createdTask = id
        await new Promise((resolve) => window.addEventListener('offline', resolve, { once: true }))
        throw TypeError('Test interrupted the receipt')
      }
      return response
    }
  })
  await page.reload()
  await tab(page, 'request')
  const menu = page.locator('#tasks')
  await menu.selectOption(original)
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#mode')?.value === 'amend')
  const count = await menu.locator('option').count()
  const field = page.getByRole('textbox', { name: '需求内容' })
  const command = '为发布清单补一份回退演练说明'
  const attempts: { nonce: string; updatedAt: string }[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/request') attempts.push(request.postDataJSON())
  })
  await page.locator('#mode').selectOption('request')
  await field.fill(command)
  await page.getByRole('button', { name: '提交需求' }).click()
  await page.locator('#yes').click()
  await page.waitForFunction(() => !!document.documentElement.dataset.createdTask)
  const created = await page.evaluate(() => document.documentElement.dataset.createdTask)
  assert.ok(created)
  await page.context().setOffline(true)
  await page.waitForSelector('#offline.retained')
  await lab.amend(original)
  await page.context().setOffline(false)
  await page.waitForSelector('#offline', { state: 'hidden' })
  await visible(page, '#hint', '尚未收到回执')
  assert.equal(await menu.inputValue(), original)
  assert.equal(await menu.locator('option').count(), count + 1)
  assert.equal(await field.inputValue(), command)
  assert.equal(attempts.length, 1)
  await fit(page, 'request retry')
  await page.setViewportSize({ width: 320, height: 640 })
  const retry = page.getByRole('button', { name: '重试提交' })
  await retry.evaluate((button) => button.scrollIntoView({ block: 'center' }))
  assert.ok(
    await retry.evaluate((button) => {
      const hint = document.querySelector('#hint')?.getBoundingClientRect()
      const nav = document.querySelector('nav')?.getBoundingClientRect()
      return hint && nav && hint.top >= 0 && button.getBoundingClientRect().bottom <= nav.top
    })
  )
  await fit(page, 'narrow request retry', 320)
  await page.setViewportSize(viewport)
  await retry.click()
  await visible(page, '#confirm', '重试提交')
  await page.locator('#yes').click()
  await visible(page, '#progress h1', command)
  assert.equal(await menu.inputValue(), created)
  assert.equal(await menu.locator('option').count(), count + 1)
  assert.equal(attempts.length, 2)
  assert.notEqual(attempts[0].updatedAt, attempts[1].updatedAt)
  assert.equal(attempts[0].nonce, attempts[1].nonce)
  console.log('PASS manual retry after a lost receipt and desktop amendment returns the same task')
}
async function verifyPhoneRequests(page: import('playwright-core').Page, lab: Lab, requests: PhoneRequests) {
  const calls = [...lab.team.calls]
  const jobs = [...lab.team.work]
  const approvals = requests.approved
  const sent: string[] = []
  page.on('request', (req) => {
    const url = new URL(req.url()).pathname
    if (url === '/request' || url === '/amend') sent.push(url)
  })
  await tab(page, 'request')
  const field = page.getByRole('textbox', { name: '需求内容' })
  const submit = page.getByRole('button', { name: '提交需求' })
  await field.fill('整理一次发布清单')
  assert.equal(await page.locator('#mode').inputValue(), 'request')
  await submit.click()
  await visible(page, '#confirm', '整理一次发布清单')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#confirm[open]', { state: 'detached' })
  assert.deepEqual(sent, [])
  assert.equal(await field.inputValue(), '整理一次发布清单')
  await submit.click()
  await page.locator('#yes').click()
  await visible(page, '#progress h1', '整理一次发布清单')
  const menu = page.getByRole('combobox', { name: '当前任务' })
  await menu.waitFor()
  assert.equal(await menu.locator('option').count(), 2)
  const selected = await menu.inputValue()
  assert.deepEqual(sent, ['/request'])
  await fit(page, 'picker')
  await tab(page, 'request')
  assert.equal(await page.locator('#mode').inputValue(), 'amend')
  await field.fill('仅供第二项使用的草稿')
  await menu.selectOption({ index: 0 })
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#tasks')?.selectedIndex === 0)
  assert.equal(await field.inputValue(), '')
  assert.equal(await page.locator('#mode').inputValue(), 'request')
  await menu.selectOption(selected)
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#mode')?.value === 'amend')
  await field.fill('按准备、验收与回退分列')
  await submit.click()
  await visible(page, '#confirm', '更新当前要求')
  await page.locator('#yes').click()
  await visible(page, '#progress .hero', '计划 v2')
  assert.deepEqual(sent, ['/request', '/amend'])
  await tab(page, 'approval')
  await page.locator('#approval button.primary').click()
  await visible(page, '#confirm', 'v2')
  await lab.amend(selected)
  await page.waitForSelector('#confirm[open]', { state: 'detached' })
  await visible(page, '#approval', '计划 v3')
  await verifyLostReceipt(page, lab, selected)
  assert.deepEqual(sent, ['/request', '/amend', '/request', '/request'])
  assert.equal(requests.approved, approvals)
  assert.deepEqual(lab.team.calls, calls)
  assert.deepEqual(lab.team.work, jobs)
  console.log(
    'PASS explicit phone request, task switch without draft leakage, amend, and stale approval dismissal'
  )
}
export async function exercisePhone(page: import('playwright-core').Page, lab: Lab) {
  await page.setViewportSize(viewport)
  page.setDefaultTimeout(16000)
  const errors: Array<string> = []
  page.on('pageerror', (error) => errors.push(error.message))
  const requests: PhoneRequests = { streams: [], sent: [], approved: 0 }
  page.on('request', (request) => {
    const route = new URL(request.url()).pathname
    if (route === '/events')
      requests.streams.push({
        id: request.postDataJSON().channelId,
        last: request.headers()['last-event-id'],
      })
    if (route === '/message') requests.sent.push(request.postDataJSON().message)
    if (route === '/approve') requests.approved++
  })
  await page.waitForSelector('#code')
  await fit(page, 'connect')
  await readOnly(page, lab)
  const renewed = await lab.desk({ action: 'renew' })
  const id = await pair(page, lab, renewed.code ?? '', {
    chat: true,
    approve: true,
    write: true,
    amend: true,
    member: 'codex',
  })
  await groupChat(page, lab, requests)
  await directAndRelay(page, lab)
  await manualTransfer(page, lab)
  await approvals(page, lab, requests)
  await withdrawDuringHandoff(page, lab)
  await verifyPhoneRequests(page, lab, requests)
  await page.context().setOffline(true)
  await page.waitForSelector('#offline')
  await lab.desk({ action: 'revoke', id })
  await page.context().setOffline(false)
  await disconnected(page, lab)
  assert.equal(await page.evaluate(() => localStorage.length), 0)
  assert.equal(lab.team.calls.length, 7)
  assert.equal(lab.team.work.length, 1)
  assert.deepEqual(errors, [])
  console.log('PASS offline revocation clears session, chat and task at 390px')
  return id
}
