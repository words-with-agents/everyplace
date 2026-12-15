const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("quota", {
  get: () => ipcRenderer.invoke("quota:get"),
  setAlias: (id, value) => ipcRenderer.invoke("quota:setAlias", id, value),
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

window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !event.repeat)
    ipcRenderer.invoke("quota:hide")
})

// Paint at 2× in the isolated preload so macOS can tint the template for either appearance.
let paintCtx
const markCache = new Map()
function loadMark(logo) {
  let promise = markCache.get(logo)
  if (!promise) {
    const mark = new Image()
    mark.src = logo
    promise = mark.decode().then(() => mark).catch(error => {
      markCache.delete(logo)
      throw error
    })
    markCache.set(logo, promise)
  }
  return promise
}

ipcRenderer.on("quota:paint", async (_event, revision, lines) => {
  const marks = await Promise.all(lines.map(({ logo }) => loadMark(logo)))
  if (!paintCtx) {
    paintCtx = new OffscreenCanvas(80, 44).getContext("2d")
    paintCtx.font = "600 14px system-ui"
  } else {
    paintCtx.clearRect(0, 0, 80, 44)
  }
  for (const [i, { value }] of lines.entries()) {
    paintCtx.drawImage(marks[i], 0, i * 15, 14, 14)
    paintCtx.fillText(value, 18, 12 + i * 15, 62)
  }
  ipcRenderer.send("quota:painted", revision, paintCtx.getImageData(0, 0, 80, 44).data)
})
