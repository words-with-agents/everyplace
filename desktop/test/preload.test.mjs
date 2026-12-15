import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"

test("the preload exposes only reader actions and never forwards IPC events", () => {
  const ipcRenderer = new EventEmitter()
  let api
  const contextBridge = {
    exposeInMainWorld(name, value) {
      assert.equal(name, "quota")
      api = value
    },
  }
  runInNewContext(readFileSync(new URL("../preload.cjs", import.meta.url), "utf8"), {
    require(name) {
      assert.equal(name, "electron")
      return { contextBridge, ipcRenderer }
    },
  })
  assert.deepEqual(Object.keys(api).sort(), ["connect", "disconnect", "get", "onChange", "onRefresh", "openEveryplace", "refresh"])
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
