const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("quota", {
  get: () => ipcRenderer.invoke("quota:get"),
  connect: (server, key) => ipcRenderer.invoke("quota:connect", server, key),
  disconnect: () => ipcRenderer.invoke("quota:disconnect"),
  refresh: () => ipcRenderer.invoke("quota:refresh"),
  openEveryplace: server => ipcRenderer.invoke("quota:openEveryplace", server),
  onRefresh(callback) {
    const listener = () => callback()
    ipcRenderer.on("quota:refreshRequested", listener)
    return () => { ipcRenderer.off("quota:refreshRequested", listener) }
  },
  onChange(callback) {
    const listener = (_event, state) => callback(state)
    ipcRenderer.on("quota:changed", listener)
    return () => { ipcRenderer.off("quota:changed", listener) }
  },
})
