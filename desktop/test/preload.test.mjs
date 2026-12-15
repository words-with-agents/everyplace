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
