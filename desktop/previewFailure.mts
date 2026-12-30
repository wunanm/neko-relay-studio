import { webFrameMain } from 'electron'
import { desktopPush } from '../packages/protocol/index.mts'

export function watchPreviewFailures(contents: Electron.WebContents) {
  // iframe load also fires on Chromium error pages. Match the direct child and its navigation generation.
  contents.on('did-fail-load', (_event, code, _message, _url, main, pid, rid) => {
    if (main || code === -3 || contents.isDestroyed()) return
    const frame = webFrameMain.fromId(pid, rid)
    if (frame && frame.parent === contents.mainFrame && /^neko-[a-f0-9-]{36}$/.test(frame.name))
      contents.send('desktop:previewFailed', desktopPush('previewFailed', frame.name))
  })
}
