const { contextBridge, ipcRenderer } = require('electron')

function subscribe(
  topic: 'desktop:maintenanceChanged' | 'desktop:phoneChanged',
  callback: (value: unknown) => void
) {
  const receive = (_: unknown, data: unknown) => callback(data)
  ipcRenderer.on(topic, receive)
  return () => ipcRenderer.removeListener(topic, receive)
}
contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  platform: typeof process === 'undefined' ? undefined : process.platform,
  releasePicker: (target: unknown) => ipcRenderer.invoke('desktop:releasePicker', target),
  onMaintenanceChanged: (callback: (value: unknown) => void) =>
    subscribe('desktop:maintenanceChanged', callback),
  onPhoneChanged: (callback: (value: unknown) => void) => subscribe('desktop:phoneChanged', callback),
  maintenance: (body: unknown) => ipcRenderer.invoke('desktop:maintenance', body),
  extensions: (body: unknown) => ipcRenderer.invoke('desktop:extensions', body),
  phone: (body: unknown) => ipcRenderer.invoke('desktop:phone', body),
  project: (body: unknown) => ipcRenderer.invoke('desktop:project', body),
  members: (body: unknown) => ipcRenderer.invoke('desktop:members', body),
  terminalPosition: (body: unknown) => ipcRenderer.invoke('desktop:terminalPosition', body),
  terminal: (body: unknown) => ipcRenderer.invoke('desktop:terminal', body),
  onTerminal: (callback: (message: unknown) => void) => {
    const receive = (_: unknown, message: unknown) => callback(message)
    ipcRenderer.on('desktop:terminalOutput', receive)
    return () => ipcRenderer.removeListener('desktop:terminalOutput', receive)
  },
  onPreviewFailure: (notify: (name: string) => void) => {
    const listener = (_event: unknown, name: string) => notify(name)
    ipcRenderer.on('desktop:previewFailed', listener)
    return () => ipcRenderer.removeListener('desktop:previewFailed', listener)
  },
  inspectElement: (target: unknown) => ipcRenderer.invoke('desktop:inspectElement', target),
  pickElement: (target: unknown) => ipcRenderer.invoke('desktop:pickElement', target),
  pickDirectory: () => ipcRenderer.invoke('desktop:pickDirectory'),
  previewDocument: (html: string) => ipcRenderer.invoke('desktop:previewDocument', html),
  openExternal: (url: string) => ipcRenderer.invoke('desktop:openExternal', url),
})
