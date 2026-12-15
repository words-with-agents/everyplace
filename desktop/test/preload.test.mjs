import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"

test("the preload exposes only quota actions and never forwards IPC events", () => {
  const ipcRenderer = new EventEmitter()
  const calls = []
  ipcRenderer.invoke = (...args) => { calls.push(args) }
  const window = new EventTarget()
  let api
  const contextBridge = {
    exposeInMainWorld(name, value) {
      assert.equal(name, "quota")
      api = value
    },
  }
  runInNewContext(readFileSync(new URL("../preload.cjs", import.meta.url), "utf8"), {
    window,
    require(name) {
      assert.equal(name, "electron")
      return { contextBridge, ipcRenderer }
    },
  })
  assert.deepEqual(Object.keys(api).sort(), ["connect", "disconnect", "get", "onChange", "onRefresh", "openEveryplace", "refresh", "setAlias"])
  api.setAlias("sample", "Home")
  assert.deepEqual(calls, [["quota:setAlias", "sample", "Home"]])

  const escape = new Event("keydown", { cancelable: true })
  escape.key = "Escape"
  escape.preventDefault()
  window.dispatchEvent(escape)
  for (const props of [{ key: "Enter" }, { key: "Escape", isComposing: true }, { key: "Escape", repeat: true }])
    window.dispatchEvent(Object.assign(new Event("keydown"), props))
  assert.equal(calls.length, 1)
  window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }))
  assert.deepEqual(calls[1], ["quota:hide"])

  const values = []
  const remove = api.onChange((...args) => values.push(args))
  ipcRenderer.emit("quota:changed", { sender: ipcRenderer }, "snapshot")
  assert.equal(remove(), undefined)
  assert.deepEqual(values, [["snapshot"]])
  assert.equal(ipcRenderer.listenerCount("quota:changed"), 0)
  const stop = api.onRefresh((...args) => values.push(args))
  ipcRenderer.emit("quota:refreshRequested", { sender: ipcRenderer })
  assert.equal(stop(), undefined)
  assert.deepEqual(values.at(-1), [])
  assert.equal(ipcRenderer.listenerCount("quota:refreshRequested"), 0)
})

test("quota:paint reuses one OffscreenCanvas and caches decoded SVG logos", async () => {
  const ipcRenderer = new EventEmitter()
  const painted = []
  ipcRenderer.send = (channel, ...args) => painted.push({ channel, args })
  let canvasCount = 0
  const frames = []
  let frame = []
  let decodeCount = 0
  const ctx = {
    font: "",
    clearRect() { frame = [] },
    drawImage() {},
    fillText(value) { frame.push(value) },
    getImageData() {
      frames.push([...frame])
      return { data: new Uint8ClampedArray(80 * 44 * 4) }
    },
  }
  class FakeCanvas {
    constructor() { canvasCount++ }
    getContext() { return ctx }
  }
  class FakeImage {
    decode() { decodeCount++; return Promise.resolve() }
  }
  runInNewContext(readFileSync(new URL("../preload.cjs", import.meta.url), "utf8"), {
    require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer }),
    window: new EventTarget(),
    OffscreenCanvas: FakeCanvas,
    Image: FakeImage,
  })
  const lines = [{ logo: "data:image/svg+xml,a", value: "80%" }, { logo: "data:image/svg+xml,b", value: "60%" }]
  const paint = ipcRenderer.listeners("quota:paint")[0]
  await Promise.all([
    paint({}, 1, lines),
    paint({}, 2, [{ ...lines[0], value: "70%" }, lines[1]]),
  ])
  assert.equal(canvasCount, 1)
  assert.deepEqual(frames, [["80%", "60%"], ["70%", "60%"]])
  assert.equal(decodeCount, 2)
  assert.equal(painted.length, 2)
  assert.equal(painted[1].args[0], 2)
})
