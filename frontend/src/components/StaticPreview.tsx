import { useEffect, useState } from 'react'
import { ensureValue } from '../viewValues'

// Only hydrate dependencies in the task's approved file set. The frame has an opaque
// origin and no network access, even for scripts that try to import additional code.
export async function localPage(
  entry: string,
  source: string,
  paths: string[],
  read: (path: string) => Promise<string>
) {
  const doc = document.implementation.createHTMLDocument('')
  doc.documentElement.innerHTML = source
  doc.querySelectorAll('base,meta[http-equiv]').forEach((n) => {
    n.remove()
  })
  const allowed = new Set(paths.map((p) => p.replaceAll('\\', '/')))
  const root = 'https://workspace.invalid/'
  const entryUrl = new URL(entry.replaceAll('\\', '/'), root)
  const files = new Map<string, Promise<string>>()
  const missing = new Set<string>()
  for (const el of doc.querySelectorAll('script[src],link[rel~="stylesheet"][href],img[src]')) {
    const field = el.tagName === 'LINK' ? 'href' : 'src'
    const raw = el.getAttribute(field) ?? ''
    if (raw.startsWith('data:')) continue
    try {
      const url = new URL(raw, entryUrl)
      const path = decodeURIComponent(url.pathname.slice(1))
      const kind =
        el.tagName === 'LINK' ? 'text/css' : el.tagName === 'IMG' ? 'image/svg+xml' : 'text/javascript'
      if (
        url.origin !== root.slice(0, -1) ||
        !allowed.has(path) ||
        !/\.(?:m?js|css|svg)$/i.test(path) ||
        (el.tagName === 'IMG' && !/\.svg$/i.test(path))
      )
        throw Error()
      if (!files.has(path)) files.set(path, read(path))
      el.setAttribute(
        field,
        `data:${kind};charset=utf-8,${encodeURIComponent(await ensureValue(files.get(path), 'files.get(path'))}`
      )
    } catch {
      el.removeAttribute(field)
      missing.add(raw)
    }
  }
  const policy =
    "default-src 'none'; base-uri 'none'; form-action 'none'; script-src data: 'unsafe-inline'; style-src data: 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"
  const meta = doc.createElement('meta')
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = policy
  doc.head.prepend(meta)
  return { html: `<!doctype html>${doc.documentElement.outerHTML}`, missing: [...missing] }
}

// A fresh mount gets a fresh, one-use URL. The browser version has no
// protocol handler and continues to render its sandboxed srcdoc.
export function StaticPreview({ html, name }: { html: string; name: string }) {
  const desktop = window.desktopAPI?.isDesktop
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!desktop) return
    let disposed = false
    const unsubscribe = window.desktopAPI?.onPreviewFailure?.((frame) => {
      if (!disposed && frame === name) setFailed(true)
    })
    void Promise.resolve()
      .then(async () => {
        if (disposed) return
        const src = await window.desktopAPI?.previewDocument?.(html)
        if (!src || !/^neko-preview:\/\/document\/[a-f0-9]{64}$/.test(src)) throw Error()
        if (!disposed) setUrl(src)
      })
      .catch(() => {
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [desktop, html, name])
  if (failed) return <p role="alert">静态预览载入失败。请确认页面不超过 8 MiB，再刷新预览。</p>
  if (desktop && !url) return <p role="status">正在载入静态预览…</p>
  return (
    <iframe
      name={name}
      sandbox="allow-scripts"
      src={url}
      srcDoc={desktop ? undefined : html}
      title="Live Preview"
    />
  )
}
