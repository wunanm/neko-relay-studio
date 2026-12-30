import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import {
  allowedNavigation,
  confirmExternal,
  installStudioPolicy,
  previewAddress,
  previewStore,
  studioHeaders,
  studioPolicy,
} from '../windowPolicy.mts'

const studio = 'http://127.0.0.1:60100'
const page = '<!doctype html><p>沙箱</p>'
test('studio policy retains existing headers and only applies to the active top frame', () => {
  const request = {
    webContentsId: 11,
    resourceType: 'mainFrame' as const,
    url: `${studio}/`,
    responseHeaders: { 'content-security-policy': ["frame-ancestors 'none'"], eTag: ['ok'] },
  }
  const result = studioHeaders(request, 11, studio)
  assert.deepEqual(result.responseHeaders, {
    'content-security-policy': ["frame-ancestors 'none'", studioPolicy],
    eTag: ['ok'],
  })
  assert.deepEqual(request.responseHeaders['content-security-policy'], ["frame-ancestors 'none'"])
  assert.match(studioPolicy, /script-src 'self';/)
  assert.match(studioPolicy, /object-src 'none';/)
  assert.match(studioPolicy, /frame-src neko-preview:/)
  assert.deepEqual(studioHeaders(request, 12, studio), {})
  assert.deepEqual(studioHeaders(request, 11, ''), {})
  assert.deepEqual(studioHeaders({ ...request, url: `${studio}1/` }, 11, studio), {})
  assert.deepEqual(studioHeaders({ ...request, resourceType: 'subFrame' }, 11, studio), {})
})

test('preview issues one short-lived HTML response bound to the active studio session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let origin = studio
  const { issue, take, clear } = previewStore(() => origin)
  const read = (url: string) => take({ method: 'GET', url })
  for (const invalid of [null, {}, 'file:///untrusted', `<!doctype html>${'字'.repeat(2800000)}`])
    assert.throws(() => issue(invalid))
  const url = issue(page)
  assert.ok(previewAddress.test(url))
  assert.equal(take({ method: 'POST', url }).status, 404)
  assert.equal(read(`${url}?extra`).status, 404)
  const response = read(url)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), page)
  const policy = response.headers.get('content-security-policy') ?? ''
  assert.ok(policy.includes(`frame-ancestors ${studio};`))
  assert.match(policy, /sandbox allow-scripts;/)
  assert.match(policy, /connect-src 'none';/)
  assert.match(policy, /script-src data: 'unsafe-inline';/)
  assert.doesNotMatch(policy, /allow-same-origin/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(read(url).status, 404)
  const replaced = issue(page)
  const cancelled = issue(page)
  assert.equal(read(replaced).status, 404)
  clear()
  assert.equal(read(cancelled).status, 404)
  const expired = issue(page)
  t.mock.timers.tick(30000)
  assert.equal(read(expired).status, 404)
  const prior = issue(page)
  origin = ''
  assert.equal(read(prior).status, 404)
  assert.throws(() => issue(page))
  clear()
})

test('external links require a visible target, explicit consent and the same active owner', async () => {
  const opened: string[] = []
  let approvals = 0
  const run = (value: unknown, response = 1, valid = true) =>
    confirmExternal(
      value,
      async (options) => {
        assert.equal(options.cancelId, 0)
        assert.equal(options.defaultId, 0)
        assert.equal(options.detail, new URL(String(value)).href)
        approvals++
        return { response }
      },
      async (href) => {
        opened.push(href)
      },
      () => valid
    )
  for (const invalid of [
    null,
    'file:///test',
    'javascript:0',
    'chatgpt://test',
    'https://user@example.org',
    'https://evil.test\\path',
    'https://evil.test/\u202e',
    'a'.repeat(4097),
  ])
    await assert.rejects(run(invalid))
  assert.equal(approvals, 0)
  await run('https://example.org', 0)
  await run('https://example.org', 1, false)
  assert.deepEqual(opened, [])
  await run('https://example.org')
  await run('chatgpt://')
  assert.deepEqual(opened, ['https://example.org/', 'chatgpt://'])
})

test('navigation separates the exact studio origin from sandbox and loopback development servers', () => {
  const context = { appBaseUrl: studio, protection: '' }
  const preview = previewStore(() => studio)
  const target = preview.issue(page)
  assert.ok(allowedNavigation(`${studio}/`, true, context))
  assert.ok(allowedNavigation(target, false, context))
  assert.ok(allowedNavigation('http://localhost:5173/', false, context))
  assert.ok(!allowedNavigation(target, true, context))
  assert.ok(!allowedNavigation(`${studio}/`, false, context))
  for (const url of [
    'https://example.org',
    'http://localhost:60100/',
    'http://user@localhost:5173/',
    'data:text/html,...',
    'about:srcdoc',
    'neko-preview://document/invalid',
  ]) {
    assert.equal(allowedNavigation(url, false, context), false)
    assert.equal(allowedNavigation(url, true, context), false)
  }
  assert.equal(allowedNavigation(target, false, { appBaseUrl: '', protection: '' }), false)
  preview.clear()
})

test('session policy guards redirects and headers and cleans up the only owner', () => {
  let attach:
    | ((
        details: Record<string, unknown>,
        reply: (value: { requestHeaders: Record<string, string> }) => void
      ) => void)
    | null = null
  let handled = false
  const mainFrame = { url: `${studio}/` }
  const ses = Object.assign(new EventEmitter(), {
    protocol: {
      handle: () => {
        handled = true
      },
      unhandle: () => {
        handled = false
      },
    },
    webRequest: {
      onHeadersReceived: () => {},
      onBeforeSendHeaders: (handler: typeof attach) => {
        attach = handler
      },
    },
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
  })
  const emitter = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame,
    session: ses,
    getURL: () => mainFrame.url,
    setWindowOpenHandler: () => {},
  })
  const wc = emitter as unknown as Electron.WebContents
  const context = () => ({ appBaseUrl: studio, protection: '', sessionToken: 'private' })
  const previews = previewStore(() => studio)
  installStudioPolicy(wc, previews, context)
  assert.throws(() => installStudioPolicy(wc, previews, context))
  const frame = { url: 'about:blank', parent: mainFrame }
  const target = previews.issue(page)
  for (const event of ['will-frame-navigate', 'will-redirect']) {
    function allowed(url: string, source = mainFrame, child = frame) {
      let blocked = false
      emitter.emit(event, {
        url,
        initiator: source,
        frame: child,
        isMainFrame: false,
        preventDefault: () => {
          blocked = true
        },
      })
      return !blocked
    }
    assert.ok(allowed(target))
    assert.ok(allowed('http://localhost:5173/'))
    assert.equal(allowed('http://localhost:5173/', { url: target }), false)
    assert.equal(allowed('http://localhost:5173/', mainFrame, { ...frame, url: target }), false)
    assert.equal(allowed(target, { url: 'http://localhost:5173/' }), false)
    for (const forbidden of [
      'http://localhost:60100/',
      `${studio}/api/health`,
      'https://example.org/',
      'http://[::1]:8080/',
    ])
      assert.equal(allowed(forbidden), false)
  }
  function headers(frame: unknown, initiatorOrigin: string) {
    let result: Record<string, string> = {}
    assert.ok(attach)
    attach(
      {
        frame,
        webContentsId: 1,
        initiatorOrigin,
        url: `${studio}/api/health`,
        requestHeaders: { 'X-NEKO-Session': 'spoof' },
      },
      (r) => {
        result = r.requestHeaders
      }
    )
    return result
  }
  assert.deepEqual(headers(mainFrame, studio), { 'X-Neko-Session': 'private' })
  assert.deepEqual(headers(frame, studio), {})
  assert.deepEqual(headers(mainFrame, 'null'), {})
  emitter.emit('destroyed')
  assert.equal(handled, false)
  assert.equal(attach, null)
  assert.equal(previews.take({ url: target, method: 'GET' }).status, 404)
})
