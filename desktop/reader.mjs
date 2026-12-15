import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { HOSTED_ORIGIN } from "../cli/src/origin.mjs"

export function serverOrigin(input) {
  const url = URL.parse(input)
  if (url?.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/")
    throw new Error("Enter the HTTPS address of your Everyplace server.")
  return url.origin
}

const readKey = /^epq_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const empty = { status: "disconnected", server: HOSTED_ORIGIN, accounts: [], updatedAt: null }

export async function createReader({ file, storage, parse, changed }) {
  let state = empty
  let credentials
  let request
  let refreshing

  function update(next) {
    state = next
    changed(state)
    return state
  }

  const local = join(dirname(file), "local-summary.json")
  if (!existsSync(file) && existsSync(local)) {
    state = { ...empty, local: true, status: "loading" }
    async function readSummary() {
      try {
        const report = parse(JSON.parse(await readFile(local, "utf8")))
        return update({ ...report, server: HOSTED_ORIGIN, local: true, status: "ready" })
      } catch {
        return update({ ...state, status: "error", error: "Couldn’t read the local quota report." })
      } finally {
        refreshing = undefined
      }
    }
    return { get: () => state, refresh: () => refreshing ??= readSummary() }
  }

  async function unlocked() {
    return await storage.isAsyncEncryptionAvailable()
      && (process.platform !== "linux" || storage.getSelectedStorageBackend() !== "basic_text")
  }

  if (existsSync(file)) {
    try {
      if (!await unlocked()) throw new Error()
      const { result } = await storage.decryptStringAsync(readFileSync(file))
      const { server, key } = JSON.parse(result)
      if (!readKey.test(key)) throw new Error()
      credentials = { server: serverOrigin(server), key }
      state = { ...empty, server, status: "loading" }
    } catch {
      state = { ...empty, error: "Couldn’t open the saved connection. Unlock your keychain, then quit and restart Everyplace." }
    }
  }

  function clear(next) {
    request?.abort()
    request = undefined
    refreshing = undefined
    credentials = undefined
    try {
      rmSync(file, { force: true })
      return update(next)
    } catch {
      return update({ ...empty, error: "Couldn’t remove the saved key. Revoke it in Everyplace." })
    }
  }

  async function sync({ server, key }, save) {
    const controller = new AbortController()
    request = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    let failure = save ? "Couldn’t connect. Check the address and try again." : "Couldn’t refresh. Try again."
    try {
      const response = await fetch(server + "/api/teleproxy/v1/summary", {
        headers: { Authorization: "Bearer " + key }, redirect: "error", signal,
      })
      if (request !== controller) return state
      if (response.status === 401 || response.status === 403) {
        const rejected = { ...empty, server, status: "unauthorized", field: "key", error: "Read key rejected. Check your workspace and connect again." }
        return save ? update(rejected) : clear(rejected)
      }
      if (!response.ok) throw new Error()
      const report = parse(await response.json())
      if (save) {
        failure = "Couldn’t save the read key securely. Unlock your keychain and try again."
        if (!await unlocked()) throw new Error()
        const encrypted = await storage.encryptStringAsync(JSON.stringify({ server, key }))
        if (request !== controller) return state
        writeFileSync(file, encrypted, { mode: 0o600 })
        credentials = { server, key }
      }
      if (request !== controller) return state
      return update({ status: "ready", server, ...report })
    } catch {
      if (request !== controller) return state
      return update(save ? { ...empty, server, error: failure } : { ...state, status: "error", error: failure })
    } finally {
      if (request === controller) {
        request = undefined
        refreshing = undefined
      }
    }
  }

  return {
    get: () => state,
    connect(server, key) {
      if (request || credentials) return state
      try {
        server = serverOrigin(server)
      } catch (error) {
        return update({ ...empty, field: "server", error: error.message })
      }
      if (typeof key !== "string" || !readKey.test(key.trim()))
        return update({ ...empty, server, field: "key", error: "Paste a Teleproxy read key from Everyplace." })
      return sync({ server, key: key.trim() }, true)
    },
    refresh() {
      if (!credentials) return state
      return refreshing ??= sync(credentials, false)
    },
    disconnect: () => clear(empty),
  }
}
