const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  maintenance: body => ipcRenderer.invoke('desktop:maintenance',body),
  extensions: body => ipcRenderer.invoke('desktop:extensions',body),
  phone: body => ipcRenderer.invoke('desktop:phone',body),
  project: body => ipcRenderer.invoke('desktop:project',body),
  members: body => ipcRenderer.invoke('desktop:members',body),
  terminalPosition: body => ipcRenderer.invoke('desktop:terminalPosition',body),
  terminal: body => ipcRenderer.invoke('desktop:terminal',body),
  onTerminal: callback => {
    const receive = (_,message)=>callback(message);
    ipcRenderer.on('desktop:terminalOutput',receive);
    return ()=>ipcRenderer.removeListener('desktop:terminalOutput',receive);
  },
  onPreviewFailure: (notify) => {
    const listener = (_event, name) => notify(name);
    ipcRenderer.on('desktop:previewFailed', listener);
    return () => ipcRenderer.removeListener('desktop:previewFailed', listener);
  },
  inspectElement: target => ipcRenderer.invoke('desktop:inspectElement', target),
  pickElement: target => ipcRenderer.invoke('desktop:pickElement', target),
  pickDirectory: () => ipcRenderer.invoke('desktop:pickDirectory'),
  openExternal: (url) => ipcRenderer.invoke('desktop:openExternal', url),
});
