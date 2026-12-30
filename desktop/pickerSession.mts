// One debugger per picker gesture. Never reuse a frame's execution context or
// attach to an existing debugger owned by DevTools or another application.
export function pickerSession(wc: Electron.WebContents, name: string, timeout = 30_000) {
  const inspector = wc.debugger
  if (inspector.isAttached()) throw Error('调试器正在使用，请稍后重试。')
  inspector.attach()
  let live = true
  let timer: NodeJS.Timeout
  let target: { id: string; promise: Promise<string> } | undefined
  function dispose() {
    finish(true)
  }
  function finish(detach: boolean) {
    if (!live) return
    live = false
    clearTimeout(timer)
    target = undefined
    wc.removeListener('destroyed', dispose)
    wc.removeListener('did-start-loading', dispose)
    wc.removeListener('render-process-gone', dispose)
    inspector.removeListener('detach', lost)
    try {
      if (detach && !wc.isDestroyed() && inspector.isAttached()) inspector.detach()
    } catch {
      /* window closed */
    }
  }
  function lost() {
    // A later debugger attachment belongs to its own caller.
    finish(false)
  }
  function check() {
    if (!live || wc.isDestroyed() || !inspector.isAttached()) throw Error('拾取已结束')
  }
  function refresh() {
    check()
    clearTimeout(timer)
    timer = setTimeout(dispose, timeout)
    timer.unref()
  }
  async function send(method: string, args: object = {}, session?: string) {
    check()
    const response = await inspector.sendCommand(method, args, session)
    check()
    return response
  }
  function frame(id: string) {
    check()
    if (target && target.id !== id) {
      dispose()
      throw Error('预览位置已变化，请重试')
    }
    if (!target)
      target = {
        id,
        promise: send('Target.attachToTarget', { targetId: id, flatten: true }).then(({ sessionId }) => {
          if (typeof sessionId !== 'string' || !sessionId) throw Error('拾取失败')
          return sessionId
        }),
      }
    return target.promise
  }
  inspector.once('detach', lost)
  wc.once('destroyed', dispose)
  wc.once('did-start-loading', dispose)
  wc.once('render-process-gone', dispose)
  refresh()
  return {
    wc,
    name,
    check,
    refresh,
    send,
    frame,
    dispose,
    get live() {
      return live
    },
  }
}
