import { phoneAction, phoneSync } from '../../../packages/protocol/phone.mts'
import { createStore } from '../shared/store'
import { createPhoneChat } from './chatStore'
import { phoneIdentity } from './phoneDevice'
import { phoneEvents, phoneRequests } from './phoneStream'
import { label, type OrderMode, orderOptions, type PhoneTab, selectedPage, time } from './phoneValues'
import type { Ask, Payload, Snapshot } from './types'

const nonce = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('')
type Phase = 'login' | 'restoring' | 'pairing' | 'offline' | 'retrying' | 'ready'
type Prompt = { title: string; description: string; intent: 'task' | 'chat' | 'leave'; accept: () => void }
export type PhoneState = {
  phase: Phase
  busy: boolean
  reading: boolean
  page: PhoneTab
  view?: Snapshot
  retainedUntil?: number
  check?: string
  message: string
  notes: { id: number; text: string }[]
  unread: number
  inbox: boolean
  notify: boolean
  prompt?: Prompt
  order: { mode?: OrderMode; text: string }
  reset: number
}
const initial = (): PhoneState => ({
  phase: 'login',
  busy: false,
  reading: false,
  page: 'progress',
  message: '',
  notes: [],
  unread: 0,
  inbox: false,
  notify: false,
  order: { text: '' },
  reset: 0,
})

// A connection owns the proof and cursors. React subscribes only to public
// display state. Invalidating the epoch also fences late device key operations.
export function createPhoneSession() {
  const store = createStore(initial())
  const { read, subscribe } = store
  const patch = (fields: Partial<PhoneState>) => store.update((old) => ({ ...old, ...fields }))
  const requests = phoneRequests()
  let proof: string | null = null
  let epoch = 0,
    failures = 0,
    noteId = 0
  let submission: { signature: string; nonce: string } | undefined
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let pairTimer: ReturnType<typeof setTimeout> | undefined
  const events = phoneEvents({
    onFrame: (frame) => chat.frame(frame),
    onSync: queueSync,
    expired: showLogin,
    interrupted: () => disconnect(true),
    ready: () => {
      failures = 0
    },
  })
  function canSubmit() {
    const state = read()
    return (
      state.phase === 'ready' &&
      !state.busy &&
      navigator.onLine &&
      !!state.view &&
      state.view.until > Date.now()
    )
  }
  function watch(channelId?: string) {
    if (proof && read().phase === 'ready') void events.watch(proof, channelId)
  }
  function tab(page: PhoneTab) {
    const state = read()
    if (
      !state.view ||
      (state.phase !== 'ready' && !state.retainedUntil) ||
      page !== selectedPage(state.view, page)
    )
      return
    patch({ page, prompt: undefined })
    window.scrollTo(0, 0)
  }
  const chat = createPhoneChat({
    time,
    watch,
    post,
    ask: ask('chat'),
    toast,
    canSubmit,
    dismissPreview() {
      if (read().prompt?.intent === 'chat') patch({ prompt: undefined })
    },
    openTask(id) {
      if (!canSubmit()) return
      if (!read().view?.tasks.some((item) => item.id === id)) return toast('该任务未共享')
      tab('progress')
      void sync(id)
    },
  })
  function controls(fields: Partial<PhoneState>) {
    patch(fields)
    chat.controls()
  }
  function toast(message: string) {
    clearTimeout(toastTimer)
    patch({ message })
    if (message) toastTimer = setTimeout(() => patch({ message: '' }), 2800)
  }
  function notice(text: string) {
    const { notes, unread, inbox } = read()
    patch({
      notes: [{ id: ++noteId, text: `${time(Date.now())}　${text}` }, ...notes].slice(0, 30),
      unread: inbox ? 0 : unread + 1,
    })
    toast(text)
    if (document.hidden && window.Notification?.permission === 'granted') {
      try {
        new Notification('Neko · 任务更新', { body: text })
      } catch {
        /* The in-page notice remains available. */
      }
    }
  }
  async function requestAlerts() {
    if (!read().notify || !read().inbox || !window.Notification) return
    const credential = proof
    patch({ notify: false })
    let grant: NotificationPermission | undefined
    try {
      grant = await Notification.requestPermission()
    } catch {
      /* In-app notifications remain available. */
    }
    if (credential !== proof || read().phase !== 'ready') return
    const text = grant === 'granted' ? '已允许浏览器通知。' : '本次使用页面内通知。'
    patch({ notes: [{ id: ++noteId, text }, ...read().notes].slice(0, 30) })
  }
  function ask(intent: Prompt['intent']): Ask {
    return (title, description, accept) => {
      const state = read()
      if (!canSubmit() || state.prompt || state.inbox) return
      patch({ prompt: { title, description, intent, accept } })
    }
  }
  function answer(prompt: Prompt | undefined, yes: boolean) {
    if (!prompt || prompt !== read().prompt) return
    patch({ prompt: undefined })
    if (yes && canSubmit()) prompt.accept()
  }
  function cancelTimers() {
    clearTimeout(toastTimer)
    clearTimeout(refreshTimer)
    clearTimeout(retryTimer)
    clearTimeout(pairTimer)
  }
  function invalidate(reset: boolean) {
    epoch++
    cancelTimers()
    requests.reset()
    if (reset) {
      clearTimeout(expiryTimer)
      events.reset()
      chat.reset()
      proof = null
      failures = 0
      submission = undefined
    } else {
      events.pause()
      chat.pause()
    }
  }
  function showLogin(message: string) {
    invalidate(true)
    sessionStorage.removeItem('nekoProof')
    const { reset, notify } = read()
    store.update(() => ({ ...initial(), reset: reset + 1, notify }))
    if (message) toast(message)
  }
  async function post(url: string, body: Payload = {}) {
    if (!navigator.onLine) throw Error('设备离线，未提交。')
    const credential = proof
    const { result, status, ok } = await requests.send<object>(url, body, credential)
    if ((status === 401 || (status === 403 && url === '/sync')) && credential && credential === proof) {
      showLogin(result.error ?? '配对已失效')
      void resumeDevice().catch(() => {})
    }
    if (!ok) throw Object.assign(Error(result.error), { status })
    return result
  }
  async function resumeDevice() {
    const stamp = epoch
    const available = () =>
      stamp === epoch && !proof && read().phase === 'login' && !read().busy && navigator.onLine
    const pair = await phoneIdentity()
    if (!pair || !available()) return
    const { challenge } = phoneAction.parse(await post('/challenge'))
    if (!available() || !challenge?.startsWith(`neko-phone-v1:${location.origin}:`)) return
    const signature = await pair.sign(challenge)
    if (available()) await perform('/pair', { key: pair.key, challenge, signature })
  }
  function allowed(url: string) {
    const state = read()
    if (state.busy || !navigator.onLine) return false
    if (url === '/pair') return state.phase === 'login'
    if (url === '/leave') return state.phase === 'pairing' || state.phase === 'ready'
    return canSubmit() && ['/request', '/amend', '/approve'].includes(url)
  }
  function receipt(url: string, data: { proof?: string; id?: string }, fromReview: boolean) {
    if (url === '/leave') {
      showLogin('已断开连接')
      return
    }
    if (url === '/pair') {
      if (!data.proof) throw Error('未收到配对凭据')
      sessionStorage.setItem('nekoProof', data.proof)
      proof = data.proof
      patch({ phase: 'restoring', reset: read().reset + 1 })
      return
    }
    if (url !== '/approve' && !fromReview) {
      patch({ order: { text: '' } })
      submission = undefined
    }
    tab('progress')
    toast(url === '/approve' ? '已提交审批' : '需求已提交，等待确认计划')
    return data.id
  }
  async function perform(url: string, body: Payload = {}) {
    if (!allowed(url)) return
    const token = ++epoch
    controls({ reading: false, busy: true })
    let next: string | undefined
    try {
      if (url === '/pair' && body.code) {
        const device = await phoneIdentity(true).catch(() => undefined)
        if (token !== epoch || !navigator.onLine) return
        if (device) body.key = device.key
      }
      const data = phoneAction.parse(await post(url, body))
      if (token !== epoch || !navigator.onLine) return
      next = receipt(url, data, url === '/amend' && body.command === undefined)
    } catch (error) {
      if (token === epoch)
        toast(
          error instanceof Error && 'status' in error ? error.message : '请求中断，请核对状态，未自动重发'
        )
    } finally {
      if (token === epoch) {
        controls({ busy: false })
        if (proof && navigator.onLine) await sync(next)
      }
    }
  }
  function submitOrder() {
    const { view, order } = read()
    const task = view?.task
    const command = order.text.trim()
    if (!view || !task || !command || command.length > 2000 || !canSubmit()) return
    const { modes } = orderOptions(task, view.rights)
    const selected = modes.find((item) => item.value === order.mode) ?? modes[0]
    if (!selected) return
    const mode = selected.value
    const signature = JSON.stringify([task.id, mode, command, task.updatedAt])
    if (submission?.signature !== signature) submission = { signature, nonce: nonce() }
    const body = {
      nonce: submission.nonce,
      command,
      note: command,
      id: task.id,
      updatedAt: task.updatedAt,
      ...(mode === 'amend' && { version: task.version, digest: task.gate?.digest, scope: 'all' }),
    }
    ask('task')(
      mode === 'amend' ? '更新当前要求？' : '新建文字任务？',
      `${selected.hint}\n${command}`,
      () => {
        if (read().order !== order) return toast('需求已变化，请重新确认')
        void perform(`/${mode}`, body)
      }
    )
  }
  function queueSync() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      if (!proof || !navigator.onLine) return
      if (read().busy || read().reading) return queueSync()
      void sync()
    }, 160)
  }
  // Never persist a phone snapshot. Offline reads belong to the same proof
  // and expire even if the network never comes back.
  function expireAt(until: number) {
    clearTimeout(expiryTimer)
    const remaining = until - Date.now()
    if (!Number.isFinite(remaining) || remaining <= 0) {
      showLogin('共享已到期，请重新配对')
      return false
    }
    expiryTimer = setTimeout(() => expireAt(until), Math.min(remaining, 2_147_483_647))
    return true
  }
  function receive(view: Snapshot) {
    if (!expireAt(view.until)) return
    const state = read()
    const previous = state.view
    const { task, tasks, rights } = view
    const changed = previous?.task?.id !== task?.id
    const stale =
      state.prompt?.intent === 'task' &&
      (changed ||
        previous?.task?.updatedAt !== task?.updatedAt ||
        previous?.task?.gate?.digest !== task?.gate?.digest ||
        previous?.task?.version !== task?.version ||
        previous?.task?.gate?.gate !== task?.gate?.gate ||
        JSON.stringify(previous?.rights) !== JSON.stringify(rights))
    if (changed) submission = undefined
    const page = selectedPage(view, previous ? state.page : undefined)
    patch({
      view,
      phase: 'ready',
      retainedUntil: undefined,
      page,
      check: undefined,
      order: changed ? { text: '' } : state.order,
      prompt: stale ? undefined : state.prompt,
    })
    chat.index(view.channels ?? [], rights)
    for (const item of tasks) {
      const last = previous?.tasks.find((entry) => entry.id === item.id)
      if (last?.status !== item.status && (last || !previous)) notice(`${item.title} · ${label(item.status)}`)
    }
    if (stale) toast('任务已更新，请重新确认')
  }
  async function sync(id = read().view?.task?.id) {
    if (!navigator.onLine || !proof || read().busy) return
    clearTimeout(pairTimer)
    clearTimeout(retryTimer)
    const token = ++epoch
    patch({ reading: true })
    try {
      const state = read()
      const next = phoneSync.parse(
        await post('/sync', {
          id,
          revision: state.phase === 'ready' ? state.view?.revision : undefined,
        })
      )
      if (token !== epoch || !navigator.onLine) return
      if ('check' in next) {
        chat.reset()
        clearTimeout(expiryTimer)
        submission = undefined
        patch({ ...initial(), reset: read().reset + 1, phase: 'pairing', check: next.check })
        pairTimer = setTimeout(() => void sync(), 1600)
        return
      }
      if ('unchanged' in next) {
        if (!read().view || read().phase !== 'ready') throw Error('需要核对当前设备授权')
      } else receive(next)
      watch(chat.channel())
    } catch (error) {
      if (token !== epoch || !proof) return
      if (error instanceof Error && 'status' in error && error.status === 409 && read().phase === 'ready') {
        queueSync()
        return
      }
      disconnect(true)
    } finally {
      if (token === epoch) controls({ reading: false })
    }
  }
  function disconnect(retry = false) {
    const state = read()
    const retainedUntil =
      proof && state.view && (state.phase === 'ready' || state.retainedUntil) ? state.view.until : undefined
    if (retainedUntil !== undefined && !expireAt(retainedUntil)) return
    invalidate(false)
    controls({
      phase: retry ? 'retrying' : 'offline',
      retainedUntil,
      busy: false,
      reading: false,
      prompt: undefined,
      inbox: false,
      check: undefined,
      message: '',
    })
    if (retry && proof && navigator.onLine) {
      const delay = Math.min(16000, 750 * 2 ** Math.min(failures++, 5))
      retryTimer = setTimeout(() => void sync(), delay + Math.random() * 250)
    }
  }
  function start() {
    const offline = () => disconnect()
    function online() {
      if (proof) {
        if (read().busy) queueSync()
        else void sync()
      } else patch({ phase: 'login' })
    }
    function visible() {
      if (document.hidden || !proof || read().busy) return
      const state = read()
      if (state.view && state.view.until <= Date.now()) return showLogin('共享已到期，请重新配对')
      // Invalidate the old approval before waiting for a fresh snapshot.
      if (state.phase === 'ready') disconnect()
      if (navigator.onLine && !read().reading) void sync()
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', visible)
    const code = location.hash.slice(1)
    if (code) history.replaceState(null, '', location.pathname)
    proof = sessionStorage.getItem('nekoProof')
    patch({ notify: window.Notification?.permission === 'default' })
    if (!navigator.onLine) disconnect()
    else if (proof) {
      patch({ phase: 'restoring' })
      void sync()
    } else if (/^[0-9]{6}$/.test(code)) void perform('/pair', { code })
    else void resumeDevice().catch(() => {})
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', visible)
      invalidate(true)
      store.update(initial)
    }
  }
  return {
    start,
    read,
    subscribe,
    chat,
    tab,
    answer,
    submitOrder,
    requestAlerts,
    actions: { ask: ask('task'), time, notice, nonce, perform },
    select(id: string) {
      const { view, prompt } = read()
      if (!canSubmit() || prompt || !view?.tasks.some((task) => task.id === id)) return
      void sync(id)
    },
    edit(value: Partial<PhoneState['order']>) {
      if (canSubmit() && !read().prompt) patch({ order: { ...read().order, ...value } })
    },
    inbox(open: boolean) {
      if (!open || (canSubmit() && !read().prompt)) patch({ inbox: open, unread: 0 })
    },
    pair(code: string) {
      if (/^[0-9]{6}$/.test(code)) void perform('/pair', { code })
    },
    cancel() {
      if (read().phase === 'pairing') void perform('/leave')
    },
    leave() {
      ask('leave')('断开此手机？', '再次访问需要重新配对。', () => void perform('/leave'))
    },
    forget() {
      showLogin('本机已退出，请在桌面撤销原设备')
    },
  }
}
export type PhoneSession = ReturnType<typeof createPhoneSession>
