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

// Paint at 2× in the isolated preload so macOS can tint the template for either appearance.
ipcRenderer.on("quota:paint", async (_event, revision, lines, logo) => {
  const mark = new Image()
  mark.src = logo
  await mark.decode()
  const ctx = new OffscreenCanvas(96, 44).getContext("2d")
  ctx.drawImage(mark, 0, 9, 26, 26)
  ctx.font = "600 14px system-ui"
  ctx.textAlign = "center"
  for (const [i, line] of lines.entries()) ctx.fillText(line, 63, 12 + i * 15, 64)
  ipcRenderer.send("quota:painted", revision, ctx.getImageData(0, 0, 96, 44).data)
})
