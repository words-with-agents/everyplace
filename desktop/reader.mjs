import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as v from "valibot"
import { HOSTED_ORIGIN } from "../cli/src/origin.mjs"

export function serverOrigin(input) {
  const url = URL.parse(input)
  if (url?.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/")
    throw new Error("Enter the HTTPS address of your Everyplace server.")
  return url.origin
}

const alias = v.pipe(v.string(), v.trim(), v.maxLength(48), v.regex(/^[^\p{Cc}]*$/u))
const day = v.optional(v.pipe(v.string(), v.isoDate(), v.check(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s))))
const tier = v.optional(v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(48)))
const details = v.object({
  email: v.optional(v.pipe(v.string(), v.email(), v.maxLength(254))),
  tier, renewsOn: day, endsOn: day, changesOn: day, nextTier: tier,
  benefits: v.optional(v.pipe(v.array(v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(160))), v.maxLength(24))),
})

const RACY_NS = 20_000_000n

function stampOf(info) {
  return { ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size }
}

async function statOptional(file) {
  try {
    return stampOf(await stat(file, { bigint: true }))
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
}

function sameStamp(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size
}

function settled(stamp, scannedAtNs) {
  if (!stamp) return true
  const latest = stamp.mtimeNs > stamp.ctimeNs ? stamp.mtimeNs : stamp.ctimeNs
  return scannedAtNs - latest >= RACY_NS
}

function readOptional(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {}
  } catch {
    return {}
  }
}

function savePrivate(file, data) {
  const tmp = file + "." + randomUUID()
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" })
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

const readKey = /^epq_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const empty = { status: "disconnected", server: HOSTED_ORIGIN, accounts: [], updatedAt: null }

export async function createReader({ file, storage, parse, changed, revalidated }) {
  let state = empty
  let credentials
  let request
  let refreshing
  let etag

  const dir = dirname(file)
  let aliases = {}
  let aliasFile

  function loadAliases() {
    const scope = credentials ? createHash("sha256").update(credentials.server + credentials.key).digest("hex") : "local"
    aliasFile = join(dir, `aliases-${scope}.json`)
    aliases = v.parse(v.fallback(v.record(v.string(), alias), {}), readOptional(aliasFile))
  }

  function setAlias(id, value) {
    if (!state.accounts.some(a => a.id === id)) throw new Error("Unknown account")
    const next = { ...aliases }
    const label = v.parse(alias, value)
    if (label) next[id] = label
    else delete next[id]
    savePrivate(aliasFile, JSON.stringify(next))
    aliases = next
    update(state)
  }

  function update(next) {
    const accounts = next.accounts.map(({ alias: _previous, ...a }) =>
      aliases[a.id] ? { ...a, alias: aliases[a.id] } : a)
    state = { ...next, accounts }
    changed(state)
    return state
  }

  const local = join(dir, "local-summary.json")
  const detailsFile = join(dir, "account-details.json")
  if (!existsSync(file) && existsSync(local)) {
    loadAliases()
    state = { ...empty, local: true, status: "loading" }
    let cached
    async function readSummary() {
      try {
        const scannedAtNs = BigInt(Date.now()) * 1_000_000n
        const [localStamp, detailsStamp] = await Promise.all([
          stat(local, { bigint: true }).then(stampOf),
          statOptional(detailsFile),
        ])
        if (
          state.status === "ready"
          && cached
          && sameStamp(cached.local, localStamp)
          && sameStamp(cached.details, detailsStamp)
          && settled(cached.local, cached.scannedAtNs)
          && settled(cached.details, cached.scannedAtNs)
          && settled(localStamp, scannedAtNs)
          && settled(detailsStamp, scannedAtNs)
        ) {
          revalidated?.(state)
          return state
        }
        let detailsFailed = false
        const [rawLocal, rawDetails] = await Promise.all([
          readFile(local, "utf8"),
          detailsStamp ? readFile(detailsFile, "utf8").catch(() => {
            detailsFailed = true
            return null
          }) : null,
        ])
        const report = parse(JSON.parse(rawLocal))
        let extra = {}
        if (rawDetails !== null) {
          try {
            extra = JSON.parse(rawDetails) ?? {}
          } catch {
            extra = {}
          }
        }
        const accounts = report.accounts.map(a => {
          const info = v.safeParse(details, extra[a.id])
          return info.success ? { ...a, details: info.output } : a
        })
        const next = update({ ...report, accounts, server: HOSTED_ORIGIN, local: true, status: "ready" })
        // The details file can be readable on the next refresh without changing its stamp.
        cached = detailsFailed ? undefined : { local: localStamp, details: detailsStamp, scannedAtNs }
        return next
      } catch {
        cached = undefined
        return update({ ...state, status: "error", error: "Couldn’t read the local quota report." })
      } finally {
        refreshing = undefined
      }
    }
    return { get: () => state, setAlias, refresh: () => refreshing ??= readSummary() }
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
      loadAliases()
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
    etag = undefined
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
      const headers = { Authorization: "Bearer " + key }
      if (!save && etag && state.status !== "loading") headers["If-None-Match"] = etag
      const response = await fetch(server + "/api/teleproxy/v1/summary", {
        headers, redirect: "error", signal,
      })
      if (request !== controller) return state
      if (response.status === 401 || response.status === 403) {
        const rejected = { ...empty, server, status: "unauthorized", field: "key", error: "Read key rejected. Check your profile and connect again." }
        return save ? update(rejected) : clear(rejected)
      }
      if (response.status === 304 && !save && state.status !== "loading") {
        const nextEtag = response.headers.get("etag")
        if (nextEtag) etag = nextEtag
        if (state.status === "ready") {
          revalidated?.(state)
          return state
        }
        return update({ ...state, status: "ready", error: undefined })
      }
      if (!response.ok) throw new Error()
      const report = parse(await response.json())
      if (save) {
        failure = "Couldn’t save the read key securely. Unlock your keychain and try again."
        if (!await unlocked()) throw new Error()
        const encrypted = await storage.encryptStringAsync(JSON.stringify({ server, key }))
        if (request !== controller) return state
        savePrivate(file, encrypted)
        credentials = { server, key }
        loadAliases()
      }
      if (request !== controller) return state
      etag = response.headers.get("etag") || undefined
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
    setAlias,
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
