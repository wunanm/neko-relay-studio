import { $ } from './dom'
import { phoneChat, phoneTask } from './phoneChat.js'
import { phoneEvents, phoneRequests } from './phoneStream.js'
import type { Payload, Snapshot } from './types'

const requests = phoneRequests()
const time = (value: string | number) =>
  value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : ''
const el = (tag: 'p', text = '', cls = '') => {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}
const nonce = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('')
const notes: string[] = []
let generation = 0
let proof = sessionStorage.getItem('nekoProof'),
  view: Snapshot | null = null,
  busy = false,
  reading = false,
  toastTimer: ReturnType<typeof setTimeout> | undefined,
  unread = 0
let connected = false,
  confirmAction: (() => void) | null = null,
  submission: { key: string; nonce: string } | null = null
function toast(text: string) {
  clearTimeout(toastTimer)
  $('#message').textContent = text
  toastTimer = setTimeout(() => {
    $('#message').textContent = ''
  }, 2800)
}
const buttons = (selector: string) => document.querySelectorAll<HTMLButtonElement>(selector)
let page = 'progress'
function tab(next: string) {
  page = next
  $('#picker').hidden = page === 'chat' || (view?.tasks.length ?? 0) < 2
  for (const button of buttons('nav button')) {
    const active = page === button.dataset.page
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
    $(`#${button.dataset.page}`).hidden = !active
  }
  window.scrollTo(0, 0)
}
for (const button of buttons('nav button')) button.onclick = () => tab(button.dataset.page ?? 'progress')
function notice(text: string) {
  notes.unshift(`${time(Date.now())}　${text}`)
  if (notes.length > 30) notes.pop()
  $('#notes').replaceChildren(...notes.map((n) => el('p', n)))
  if (!$('#inbox').open) $('#alerts').textContent = `通知 ${++unread}`
  toast(text)
  if (document.hidden && window.Notification?.permission === 'granted') {
    try {
      new Notification('Neko · 任务更新', { body: text })
    } catch {
      /* In-page notifications remain available. */
    }
  }
}
$('#alerts').onclick = () => {
  unread = 0
  $('#alerts').textContent = '通知'
  $('#inbox').showModal()
}
$('#back').onclick = () => $('#inbox').close()
$('#notify').hidden = !window.Notification || Notification.permission !== 'default'
$('#notify').onclick = async () => {
  try {
    await Notification.requestPermission()
  } catch {}
  $('#notify').hidden = true
  $('#notes').prepend(
    el('p', Notification.permission === 'granted' ? '已允许浏览器通知。' : '本次使用页面内通知。')
  )
}
function showLogin(message: string) {
  cancelTimers()
  events.reset()
  requests.reset()
  chat.reset()
  tasksView.clear()
  failures = 0
  ++generation
  busy = false
  reading = false
  unread = 0
  $('#alerts').textContent = '通知'
  $('#offline').hidden = true
  proof = null
  view = null
  submission = null
  confirmAction = null
  connected = false
  notes.length = 0
  sessionStorage.removeItem('nekoProof')
  for (const d of document.querySelectorAll('dialog')) d.close()
  for (const q of [
    '#result',
    '#notes',
    '#tasks',
    '#mode',
    '#hint',
    '#permission',
    '#check',
    '#message',
    '#confirm h2',
    '#confirm p',
    '#expires',
  ])
    $(q).replaceChildren()
  $('#order').reset()
  $('#pair').reset()
  $('#wait').hidden = $('#work').hidden = $('nav').hidden = $('#alerts').hidden = true
  $('#login').hidden = false
  $('#link').textContent = '手机协作'
  $('#link').className = ''
  tab('progress')
  // A rejected sync invalidates its own generation. Its finally block
  // will not re-enable the pairing form after an offline revocation.
  controls()
  if (message) toast(message)
}
async function post<T extends object>(url: string, body: Payload = {}) {
  if (!navigator.onLine) throw Error('设备离线，未提交。')
  const credential = proof
  const { result, status, ok } = await requests.send<T>(url, body, credential)
  if (status === 401 && credential === proof && credential) {
    showLogin(result.error ?? '配对已失效')
    void resumeDevice().catch(() => {})
  }
  if (!ok) throw Object.assign(Error(result.error), { status })
  return result
}
function ask(title: string, description: string, run: () => void) {
  $('#confirm h2').textContent = title
  $('#confirm p').textContent = description
  confirmAction = run
  $('#confirm').showModal()
}
$('#no').onclick = () => {
  $('#confirm').close()
  confirmAction = null
}
$('#confirm').addEventListener('close', () => {
  if (!$('#confirm').open) {
    confirmAction = null
    $('#confirm h2').replaceChildren()
    $('#confirm p').replaceChildren()
  }
})
$('#yes').onclick = () => {
  $('#confirm').close()
  confirmAction?.()
  confirmAction = null
}
function controls() {
  chat.controls()
  for (const q of ['#pair button', '#order button', '#tasks', '#leave', '#cancel', '#mode']) {
    ;($(q) as HTMLButtonElement | HTMLSelectElement).disabled =
      busy || (reading && !view) || (!connected && !!view)
  }
  tasksView.controls(!connected || busy)
}
// Keep private keys non-extractable. Never persist a session, pairing PIN or conversation.
function keyStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('neko-phone-v1', 1)
    request.onerror = () => reject(request.error)
    request.onupgradeneeded = () => request.result.createObjectStore('device')
    request.onsuccess = () => resolve(request.result)
  })
}
async function accessDevice(value?: CryptoKeyPair) {
  const db = await keyStore()
  try {
    return await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
      const tx = db.transaction('device', value ? 'readwrite' : 'readonly'),
        store = tx.objectStore('device')
      const req = value ? store.put(value, 'identity') : store.get('identity')
      tx.oncomplete = () => resolve(value ?? (req.result as CryptoKeyPair | undefined))
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
const encodeDevice = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)))
async function phoneIdentity(create = false) {
  if (!['52147', '42147'].includes(location.port) || !crypto.subtle) return
  let pair = await accessDevice()
  if (!pair && create) {
    pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
    await accessDevice(pair)
  }
  if (!pair) return
  const key = encodeDevice(await crypto.subtle.exportKey('spki', pair.publicKey))
  return {
    key,
    sign: async (challenge: string) =>
      encodeDevice(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          pair.privateKey,
          new TextEncoder().encode(challenge)
        )
      ),
  }
}
async function resumeDevice() {
  const pair = await phoneIdentity()
  if (!pair) return
  const stamp = generation
  const { challenge } = await post<{ challenge?: string }>('/challenge')
  if (!challenge?.startsWith(`neko-phone-v1:${location.origin}:`)) return
  const signature = await pair.sign(challenge)
  if (stamp !== generation || busy || proof) return
  await perform('/pair', { key: pair.key, challenge, signature })
}
async function perform(url: string, body: Payload = {}) {
  if (busy || !navigator.onLine || (url !== '/pair' && url !== '/leave' && !connected)) return
  const token = ++generation
  reading = false
  busy = true
  controls()
  let next: string | undefined
  try {
    if (url === '/pair' && body.code) {
      const device = await phoneIdentity(true).catch(() => undefined)
      if (device) body.key = device.key
    }
    const data = await post<{ proof?: string; id?: string }>(url, body)
    if (token !== generation || !navigator.onLine) return
    if (url === '/leave') {
      showLogin('已断开连接')
      return
    }
    if (url === '/pair') {
      if (!data.proof) throw Error('未收到配对凭据')
      proof = data.proof
      sessionStorage.setItem('nekoProof', proof)
      $('#code').value = ''
    } else {
      if (url !== '/approve') {
        $('#order textarea').value = ''
        submission = null
      }
      next = data.id
      tab('progress')
      toast(url === '/approve' ? '已提交审批' : '需求已提交，等待确认计划')
    }
  } catch (e) {
    if (token === generation) toast((e as Error).message || '请求中断，请核对任务状态')
  } finally {
    if (token === generation) {
      busy = false
      controls()
      if (proof && navigator.onLine) await sync(next)
    }
  }
}
$('#pair').onsubmit = (e) => {
  e.preventDefault()
  void perform('/pair', { code: $('#code').value })
}
$('#leave').onclick = () => ask('断开此手机？', '再次访问需要重新配对。', () => perform('/leave'))
$('#forget').onclick = () => showLogin('本机已退出，请在桌面撤销原设备')
$('#cancel').onclick = () => perform('/leave')
$('#tasks').onchange = () => {
  const id = $('#tasks').value
  $('#tasks').value = view?.task?.id ?? ''
  void sync(id)
}
$('#order').onsubmit = (e) => {
  e.preventDefault()
  if (!view?.task) return
  const task = view.task,
    command = $('#order textarea').value.trim(),
    mode = $('#mode').value
  if (!command || !mode) return
  const key = [task.id, mode, command].join('|')
  if (submission?.key !== key) submission = { key, nonce: nonce() }
  const body = { nonce: submission.nonce, command, note: command, id: task.id, updatedAt: task.updatedAt }
  ask(mode === 'amend' ? '更新当前要求？' : '新建文字任务？', `${$('#hint').textContent}\n${command}`, () =>
    perform(`/${mode}`, body)
  )
}
const tasksView = phoneTask({ time, ask, notice, perform, nonce })
let syncTimer: ReturnType<typeof setTimeout> | undefined,
  reconnectTimer: ReturnType<typeof setTimeout> | undefined,
  pairTimer: ReturnType<typeof setTimeout> | undefined,
  failures = 0
const events = phoneEvents({
  onFrame: (frame) => chat.frame(frame),
  onSync: queueSync,
  expired: showLogin,
  interrupted: () => disconnect(true),
  ready: () => {
    failures = 0
  },
})
function watch(channelId?: string) {
  if (proof && connected && view) void events.watch(proof, channelId)
}
const chat = phoneChat({
  dismissPreview() {
    if (page !== 'chat' || !$('#confirm').open) return
    confirmAction = null
    $('#confirm').close()
  },
  time,
  watch,
  post,
  ask,
  toast,
  canSubmit: () => connected && !busy && navigator.onLine,
  openTask: (id) => {
    if (!view?.tasks.some((item) => item.id === id)) return toast('该任务未共享')
    tab('progress')
    void sync(id)
  },
})
function cancelTimers() {
  clearTimeout(syncTimer)
  clearTimeout(reconnectTimer)
  clearTimeout(pairTimer)
}
function queueSync() {
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    if (!proof || !navigator.onLine) return
    if (busy || reading) {
      queueSync()
      return
    }
    void sync()
  }, 160)
}
function render(next: Snapshot) {
  const previous = view
  view = next
  const { task, tasks, rights } = next
  $('#login').hidden = $('#wait').hidden = true
  $('#work').hidden = $('nav').hidden = $('#alerts').hidden = false
  $('#expires').textContent = `共享至 ${time(next.until)}`
  chat.index(next.channels ?? [], rights)
  for (const button of buttons('nav button:not([data-page=chat])')) button.hidden = !task
  $('#picker').hidden = page === 'chat' || tasks.length < 2
  if (previous?.task?.updatedAt !== task?.updatedAt && $('#confirm').open) {
    $('#confirm').close()
    confirmAction = null
    toast('任务已更新，请重新确认')
  }
  if (task) {
    tasksView.render(task, next, previous)
  } else {
    tasksView.clear()
    for (const selector of ['#tasks', '#result']) $(selector).replaceChildren()
  }
  if (!previous || $(`[data-page=${page}]`).hidden) tab(next.channels?.length ? 'chat' : 'progress')
}
async function sync(id = view?.task?.id) {
  if (!navigator.onLine || !proof || busy) return
  clearTimeout(pairTimer)
  clearTimeout(reconnectTimer)
  const token = ++generation
  reading = true
  try {
    const next = await post<Snapshot & { check?: string; unchanged?: boolean }>('/sync', {
      id,
      revision: connected ? view?.revision : undefined,
    })
    if (token !== generation) return
    connected = true
    $('#offline').hidden = true
    $('#link').textContent = '● 已连接'
    $('#link').className = 'ok'
    if (next.check) {
      $('#login').hidden = true
      $('#wait').hidden = false
      $('#check').textContent = next.check
      // A pending device has no stream permission. Only poll the pairing challenge.
      pairTimer = setTimeout(() => void sync(), 1600)
    } else {
      if (!next.unchanged) render(next)
      watch(chat.channel())
    }
  } catch (error) {
    if (token !== generation || !proof) return
    if ((error as { status?: number }).status === 409 && connected) {
      queueSync()
      return
    }
    disconnect(true)
  } finally {
    if (token === generation) {
      reading = false
      controls()
    }
  }
}
function disconnect(retry = false) {
  generation++
  cancelTimers()
  events.pause()
  requests.reset()
  busy = false
  reading = false
  connected = false
  confirmAction = null
  chat.pause()
  for (const d of document.querySelectorAll('dialog')) d.close()
  for (const q of ['#wait', '#work', '#alerts', 'nav', '#login']) $(q).hidden = true
  $('#offline').hidden = false
  $('#link').textContent = retry ? '连接中断 · 自动重试' : '设备离线 · 禁止提交'
  $('#link').className = ''
  toast('')
  controls()
  if (retry && proof && navigator.onLine) {
    const delay = Math.min(16000, 750 * 2 ** Math.min(failures++, 5))
    reconnectTimer = setTimeout(() => void sync(), delay + Math.random() * 250)
  }
}
window.addEventListener('offline', () => disconnect())
window.addEventListener('online', () => {
  if (proof) {
    if (busy) queueSync()
    else void sync()
  } else {
    $('#offline').hidden = true
    $('#login').hidden = false
    $('#link').textContent = '请重新配对'
  }
})
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/phone.sw.js').catch(() => {})
if (!navigator.onLine) disconnect()
const code = location.hash.slice(1)
if (code) history.replaceState(null, '', '/')
if (proof) {
  $('#login').hidden = true
  void sync()
} else if (/^[0-9]{6}$/.test(code)) {
  $('#code').value = code
  void perform('/pair', { code })
} else void resumeDevice().catch(() => {})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !reading) void sync()
})
