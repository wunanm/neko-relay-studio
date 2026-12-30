import { desktopInvoke } from '../packages/protocol/index.mts'
import { pickerSession } from './pickerSession.mts'
import { previewAddress } from './windowPolicy.mts'

// Runs inside the selected preview frame. Only layout and a bounded markup excerpt leave it.
function describe(x: number, y: number, doc = document) {
  const hit = doc.elementFromPoint(x, y)
  const el = hit?.closest('button,a,[role=button]') ?? hit
  if (!hit || !doc.defaultView || !el || hit.closest('input,textarea,select,[contenteditable=true],iframe'))
    return null
  const parts = []
  for (let n: Element | null = el; n && parts.length < 7; n = n.parentElement) {
    if (n.id) {
      parts.unshift(`#${CSS.escape(n.id)}`)
      break
    }
    const localName = n.localName
    const siblings = Array.from(n.parentElement?.children || []).filter((s) => s.localName === localName)
    parts.unshift(n.localName + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(n) + 1})` : ''))
  }
  const style = doc.defaultView.getComputedStyle(el),
    box = el.getBoundingClientRect()
  const node = el.cloneNode(false) as Element
  for (const attr of Array.from(node.attributes))
    if (!['class', 'id', 'role', 'aria-label', 'title'].includes(attr.name)) node.removeAttribute(attr.name)
  node.textContent = ('innerText' in el ? String(el.innerText) : '').slice(0, 1200)
  const left = Math.max(0, box.left),
    top = Math.max(0, box.top)
  return {
    selector: parts.join(' > '),
    html: node.outerHTML.slice(0, 2048),
    color: style.color,
    background: style.backgroundColor,
    width: box.width,
    height: box.height,
    left,
    top,
    right: Math.min(doc.defaultView.innerWidth, box.right),
    bottom: Math.min(doc.defaultView.innerHeight, box.bottom),
  }
}
export function registerPicker(
  ipcMain: Electron.IpcMain,
  windowFor: () => Electron.BrowserWindow,
  originFor: () => string
) {
  let current: ReturnType<typeof pickerSession> | undefined
  ipcMain.handle('desktop:releasePicker', (event, target) =>
    desktopInvoke('releasePicker', target, () => {
      const wc = windowFor()?.webContents
      if (
        !wc ||
        event.sender !== wc ||
        event.senderFrame !== wc.mainFrame ||
        !originFor() ||
        new URL(wc.getURL()).origin !== originFor()
      )
        throw Error('拾取来源无效')
      if (current?.wc === wc && current.name === target.name) current.dispose()
    })
  )
  ipcMain.handle('desktop:inspectElement', (event, target) =>
    desktopInvoke('inspectElement', target, () => select(event, target, true))
  )
  ipcMain.handle('desktop:pickElement', (event, target) =>
    desktopInvoke('pickElement', target, () => select(event, target, false))
  )
  async function select(
    event: Electron.IpcMainInvokeEvent,
    target: { name: string; x: number; y: number },
    preview: boolean
  ) {
    if (!target || typeof target.name !== 'string') throw Error('拾取参数无效')
    const { name, x, y } = target
    const wc = windowFor()?.webContents
    function verifySource() {
      if (
        !wc ||
        event.sender !== wc ||
        event.senderFrame !== wc.mainFrame ||
        new URL(wc.getURL()).origin !== originFor() ||
        !/^neko-[a-f0-9-]{36}$/.test(name) ||
        !Number.isFinite(x) ||
        !Number.isFinite(y)
      )
        throw Error('拾取来源无效')
    }
    verifySource()

    const frame = wc.mainFrame.frames.find((item) => item.name === name)
    if (!frame) throw Error('预览页尚未加载')
    const selectedFrame = frame
    const url = new URL(frame.url)
    function validatePreviewUrl() {
      if (
        !previewAddress.test(url.href) &&
        (!['http:', 'https:'].includes(url.protocol) ||
          !['127.0.0.1', 'localhost'].includes(url.hostname) ||
          url.origin === originFor())
      )
        throw Error('仅支持本地开发服或静态预览')
    }
    validatePreviewUrl()
    if (current?.wc !== wc || current.name !== name) current?.dispose()
    const lease = current?.live ? current : pickerSession(wc, name)
    current = lease
    lease.refresh()
    try {
      return await capture()
    } catch (error) {
      lease.dispose()
      throw error
    } finally {
      if (!preview) lease.dispose()
    }
    async function capture() {
      const rect = async () =>
        wc.executeJavaScript(
          `document.querySelector("iframe[name=${name}]")?.getBoundingClientRect().toJSON()`
        )
      const box = await rect()
      if (!box || x < 0 || y < 0 || x >= box.width || y >= box.height) throw Error('请重新选择元素')
      // A sandboxed static preview has an opaque origin. Inspect it inside its own frame.
      // WebFrameMain has no isolated-world method. Use Chromium's per-frame
      // execution context and fail closed if the frame changes during selection.
      let info:
        | {
            width: number
            height: number
            left: number
            top: number
            right: number
            bottom: number
            html: string
            selector: string
            color: string
            background: string
          }
        | undefined
      {
        // Resolve the exact iframe element in this window. A sandboxed frame can
        // be a separate Chromium target, even for local HTML.
        const send = lease.send
        const { root } = await send('DOM.getDocument')
        const { nodeIds } = await send('DOM.querySelectorAll', {
          nodeId: root.nodeId,
          selector: `iframe[name=${name}]`,
        })
        if (nodeIds.length !== 1) throw Error('预览位置已变化，请重试')
        const {
          node: { frameId },
        } = await send('DOM.describeNode', { nodeId: nodeIds[0] })
        if (!frameId) throw Error('预览尚未加载')
        const { frameTree } = await send('Page.getFrameTree')
        let session: string | undefined
        async function applyFrameTreeChildFramesFrame() {
          const { targetInfos } = await send('Target.getTargets')
          const targetInfo = targetInfos.find((item: { targetId: string }) => item.targetId === frameId)
          if (
            targetInfo?.type !== 'iframe' ||
            targetInfo.parentFrameId !== frameTree.frame.id ||
            targetInfo.url !== url.href
          )
            throw Error('预览位置已变化，请重试')
          session = await lease.frame(frameId)
        }
        if (
          !(frameTree.childFrames ?? []).some(
            ({ frame: f }: { frame: { id: string; url: string; urlFragment?: string } }) =>
              f.id === frameId && f.url + (f.urlFragment ?? '') === url.href
          )
        ) {
          await applyFrameTreeChildFramesFrame()
        }
        const { executionContextId } = await send(
          'Page.createIsolatedWorld',
          { frameId, worldName: 'neko-preview-picker' },
          session
        )
        const { result } = await send(
          'Runtime.evaluate',
          {
            contextId: executionContextId,
            expression: `(${describe.toString()})(${x},${y})`,
            returnByValue: true,
            timeout: 1500,
          },
          session
        )
        info = result?.value
      }
      lease.check()
      verifySource()
      const verifyGeometry = async (value: typeof info) => {
        if (
          !value ||
          ![value.width, value.height, value.left, value.top, value.right, value.bottom].every(
            Number.isFinite
          )
        )
          throw Error('请选择非输入框的可见元素')
        const current = await rect()
        if (selectedFrame.url !== url.href || JSON.stringify(current) !== JSON.stringify(box))
          throw Error('预览位置已变化，请重试')
        return value
      }
      info = await verifyGeometry(info)

      const left = Math.max(0, Math.ceil(box.left + Math.max(0, info.left)))
      const top = Math.max(0, Math.ceil(box.top + Math.max(0, info.top)))
      const width = Math.floor(box.left + Math.min(box.width, info.right)) - left
      const height = Math.floor(box.top + Math.min(box.height, info.bottom)) - top
      if (width < 1 || height < 1) throw Error('所选元素不可见')
      if (preview) return { left: left - box.left, top: top - box.top, width, height }
      const verifyVisibleWindow = async () => {
        wc.invalidate()
        await wc.executeJavaScript(
          'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))'
        )
        if (selectedFrame.url !== url.href || JSON.stringify(await rect()) !== JSON.stringify(box))
          throw Error('预览位置已变化，请重试')
        if (!wc.isOffscreen() && (!windowFor().isVisible() || windowFor().isMinimized()))
          throw Error('请在可见的预览窗口拾取')
      }
      await verifyVisibleWindow()

      const z = wc.getZoomFactor()
      const img = await wc.capturePage(
        {
          x: Math.ceil(left * z),
          y: Math.ceil(top * z),
          width: Math.floor(width * z),
          height: Math.floor(height * z),
        },
        { stayHidden: true, stayAwake: true }
      )
      if (selectedFrame.url !== url.href || JSON.stringify(await rect()) !== JSON.stringify(box))
        throw Error('预览已变化，请重试')
      lease.check()
      verifySource()
      const png = img.toPNG()
      if (!png.length || png.length > 8388608) throw Error('截图不可用或过大，请选择更小元素')
      const short = (s: unknown, n: number) => String(s ?? '').slice(0, n)
      const html = new TextDecoder().decode(Buffer.from(short(info.html, 2048)).subarray(0, 2048), {
        stream: true,
      })
      return {
        image: `data:image/png;base64,${png.toString('base64')}`,
        text: [
          `预览元素 ${short(info.selector, 320)}`,
          Math.round(info.width) +
            ' × ' +
            Math.round(info.height) +
            ' px · 前景 ' +
            short(info.color, 64) +
            ' · 背景 ' +
            short(info.background, 64),
          html,
        ].join('\n'),
      }
    }
  }
}
