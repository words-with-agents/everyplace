import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow, Menu, nativeImage, Notification, powerMonitor, safeStorage, screen, shell, Tray } from "electron"
import { parse } from "valibot"
import { TeleproxySummary } from "../shared/teleproxy.ts"
import { viewPath } from "../shared/workspace-routes.ts"
import { createReader, serverOrigin } from "./reader.mjs"
import { logos } from "./src/brands.mjs"
import { alerts, traySummary } from "./src/model.mjs"

const mac = process.platform === "darwin"
const file = (...parts) => join(app.getAppPath(), ...parts)
const page = file("dist", "index.html")
let tray
let panel

function show() {
  const anchor = tray.getBounds()
  const area = screen.getDisplayMatching(anchor).workArea
  const height = Math.min(530, area.height)
  const width = Math.min(368, area.width)
  const x = Math.round(anchor.x + (anchor.width - width) / 2)
  const y = anchor.y < area.y + area.height / 2 ? anchor.y + anchor.height + 4 : anchor.y - height - 4
  panel.setBounds({
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
    width, height,
  })
  panel.show()
  panel.focus()
}

async function start() {
  app.dock?.hide()
  app.setAppUserModelId("dev.everyplace.desktop")
  const icon = nativeImage.createFromPath(file("assets", mac ? "trayTemplate.png" : "icon.png"))
  if (mac) icon.setTemplateImage(true)
  tray = new Tray(mac ? icon : icon.resize({ width: 32 }))
  panel = new BrowserWindow({
    show: false, frame: false, resizable: false, skipTaskbar: true, fullscreenable: false,
    transparent: true, roundedCorners: false,
    width: 368, height: 530,
    webPreferences: {
      preload: file("preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, spellcheck: false, partition: "quota",
    },
  })
  const web = panel.webContents
  web.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  web.session.setPermissionCheckHandler(() => false)
  web.setWindowOpenHandler(() => ({ action: "deny" }))
  web.on("will-navigate", event => event.preventDefault())
  let revision = 0
  let pageReady = false
  let lastToolTip
  let lastPaintKey
  function updateTitle(state) {
    const { title, lines } = traySummary(state, Date.now())
    const toolTip = title ? "Everyplace · " + title : "Everyplace"
    if (toolTip !== lastToolTip) {
      lastToolTip = toolTip
      tray.setToolTip(toolTip)
    }
    if (!mac || !pageReady) return
    const paintKey = lines.length ? lines.map(({ provider, value }) => `${provider}\0${value}`).join("\n") : ""
    if (paintKey === lastPaintKey) return
    lastPaintKey = paintKey
    revision++
    if (lines.length) web.send("quota:paint", revision, lines.map(({ provider, value }) => ({ logo: logos[provider], value })))
    else tray.setImage(icon)
  }
  if (mac) web.ipc.on("quota:painted", (event, id, pixels) => {
    if (event.senderFrame !== web.mainFrame || id !== revision || !(pixels instanceof Uint8ClampedArray)
      || pixels.length !== 80 * 44 * 4) return
    const image = nativeImage.createFromBitmap(Buffer.from(pixels), { width: 80, height: 44, scaleFactor: 2 })
    image.setTemplateImage(true)
    tray.setImage(image)
  })
  let previous
  const reader = await createReader({
    file: join(app.getPath("userData"), "workspace.bin"),
    storage: safeStorage,
    parse: data => parse(TeleproxySummary, data),
    revalidated: updateTitle,
    changed(state) {
      if (panel.isVisible()) web.send("quota:changed", state)
      updateTitle(state)
      if (Notification.isSupported()) {
        for (const notice of alerts(previous, state, Date.now())) {
          const message = new Notification(notice)
          message.on("click", show)
          message.show()
        }
      }
      if (state.status !== "error") previous = state
    },
  })

  const actions = {
    ...reader,
    openEveryplace: server => shell.openExternal(serverOrigin(server ?? reader.get().server) + viewPath("teleproxy")),
  }
  for (const [name, action] of Object.entries(actions)) {
    web.ipc.handle("quota:" + name, (event, ...args) => {
      if (event.senderFrame !== web.mainFrame || event.senderFrame.url !== pathToFileURL(page).href)
        throw new Error("Untrusted sender")
      return action(...args)
    })
  }

  let quitting = false
  app.on("before-quit", () => { quitting = true })
  panel.on("close", event => {
    if (quitting) return
    event.preventDefault()
    panel.hide()
  })
  panel.on("blur", () => panel.hide())
  panel.on("show", () => {
    web.send("quota:changed", reader.get())
    reader.refresh()
  })
  function refreshFromMenu() {
    if (panel.isVisible()) web.send("quota:refreshRequested")
    else reader.refresh()
  }
  web.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return
    if (input.key === "Escape") panel.hide()
    else if ((mac ? input.meta : input.control) && input.key.toLowerCase() === "r") {
      event.preventDefault()
      if (!input.isAutoRepeat) refreshFromMenu()
    }
  })
  const menu = Menu.buildFromTemplate([
    { label: "Show quotas", click: show },
    { label: "Refresh quotas", click: refreshFromMenu },
    { type: "separator" },
    { role: "quit", label: "Quit Everyplace" },
  ])
  tray.on("click", () => panel.isVisible() ? panel.hide() : show())
  tray.on("right-click", () => tray.popUpContextMenu(menu))
  app.on("activate", show)
  app.on("second-instance", show)
  let pollTimer
  function startPolling() {
    if (!pollTimer) pollTimer = setInterval(reader.refresh, 30_000)
  }
  function stopPolling() {
    if (!pollTimer) return
    clearInterval(pollTimer)
    pollTimer = undefined
  }
  powerMonitor.on("suspend", stopPolling)
  powerMonitor.on("resume", () => {
    startPolling()
    reader.refresh()
  })
  app.on("before-quit", stopPolling)
  startPolling()
  void reader.refresh()
  await panel.loadFile(page)
  pageReady = true
  updateTitle(reader.get())
  show()
}

if (app.requestSingleInstanceLock()) app.whenReady().then(start)
else app.quit()
