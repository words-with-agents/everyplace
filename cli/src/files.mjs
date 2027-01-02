import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, closeSync, existsSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)
export const MAX_BODY = 256 * 1024

export const PRIVATE_BUNDLES = "private/bundles"

export function isPrivateBundleSkill(realDir) {
  const files = dirname(realDir)
  const revision = dirname(files)
  const bundle = dirname(revision)
  return basename(files) === "files" && basename(revision).startsWith("revision-") &&
    SKILL_NAME.test(basename(bundle)) && dirname(bundle).endsWith(sep + join(PRIVATE_BUNDLES))
}

/** Where agents look for user skills. Everyplace links its copy into each one that has no skill by that name. Antigravity follows the codex setting. */
export const skillDestinations = (home) => ({
  claude: join(home, ".claude", "skills"),
  codex: join(home, ".agents", "skills"),
  // Antigravity's home isn't created on computers without it.
  ...(existsSync(join(home, ".gemini")) && { antigravity: join(home, ".gemini", "config", "skills") }),
})
export const agentSkillDirs = (home) => Object.values(skillDestinations(home))

export function readLink(path) {
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return readlinkSync(path)
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
  }
}

export function adoptableTarget(link, old, target, recorded, roots) {
  if (old === undefined || old === target || recorded || !roots.length) return
  const resolved = resolve(dirname(link), old)
  if (roots.some(root => {
    const rel = relative(root, resolved)
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  })) return old
}

export function manifestFile(store) {
  return join(store, ".everyplace-manifest.json")
}

/**
 * The first `max` characters of a text, as a string of their own. V8 keeps the whole text alive while
 * a slice of it is in use. Unlike a UTF-8 round trip, a UTF-16 copy preserves a surrogate pair cut in half.
 */
export function ownPrefix(text, max) {
  if (text.length <= max) return text
  return Buffer.from(text.slice(0, max), "utf16le").toString("utf16le")
}

export const hash = (text) => createHash("sha256").update(text).digest("hex")
export const pairingKey = config => hash(JSON.stringify([config.server, config.workspaceId, config.machineId, config.token]))
export const workflowFolder = (where, config) => join(where.data, "workflows", config ? pairingKey(config) : "local")
/** The Teleproxy account folder on this computer: the one the environment names, or the default place. */
export const claudePool = (home, env) => env.TELEPROXY_POOL_DIR || join(home, ".local", "share", "everyplace", "accounts")

/** Detects duplicate keys at any object nesting level in valid RFC 8259 JSON text. */
export function hasDuplicateJsonKeys(text) {
  const stack = []
  let expectKey = false
  for (let i = 0, n = text.length; i < n; i++) {
    const code = text.charCodeAt(i)
    if (code === 34) {
      const start = i
      let escaped = false
      i++
      while (i < n) {
        const ch = text.charCodeAt(i)
        if (ch === 34) break
        if (ch === 92) {
          escaped = true
          i += 2
          continue
        }
        i++
      }
      if (expectKey && i < n) {
        const keys = stack[stack.length - 1]
        const key = escaped ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i)
        if (keys.has(key)) return true
        keys.add(key)
        expectKey = false
      }
    } else if (code === 123) {
      stack.push(new Set())
      expectKey = true
    } else if (code === 91) {
      stack.push(null)
      expectKey = false
    } else if (code === 125 || code === 93) {
      stack.pop()
      expectKey = false
    } else if (code === 44) {
      expectKey = stack.length > 0 && stack[stack.length - 1] !== null
    } else if (code === 58) {
      expectKey = false
    }
  }
  return false
}
export const safeLstat = (path, bigint = false) => {
  try {
    return lstatSync(path, { bigint, throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

export const lexists = (path) => safeLstat(path) !== undefined

const RACY_MS = 20
const MAX_VERIFIED_FILES = 16_384
const MAX_MANIFEST_CACHE = 32
const verifiedFiles = new Map()
const manifestCache = new Map()

export const realNow = () => performance.timeOrigin + performance.now()

export function stampOf(entry) {
  if (!entry) return { stamp: "missing", settled: true }
  const now = realNow()
  const settled = now - Number(entry.mtimeNs) / 1e6 > RACY_MS && now - Number(entry.ctimeNs) / 1e6 > RACY_MS
  return {
    stamp: `${entry.dev}:${entry.ino}:${entry.mode}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`,
    settled,
  }
}

export const fileStamp = file => stampOf(lstatSync(file, { bigint: true, throwIfNoEntry: false }))
export const statStamp = file => stampOf(statSync(file, { bigint: true, throwIfNoEntry: false }))

export function readCachedManifest(store) {
  const path = manifestFile(store)
  const { stamp, settled } = statStamp(path)
  if (stamp === "missing") {
    manifestCache.delete(path)
    return null
  }
  const hit = manifestCache.get(path)
  if (hit && hit.stamp === stamp) return hit
  const raw = readFileSync(path, "utf8")
  const parsed = JSON.parse(raw)
  const entry = { stamp, raw, parsed, linkCount: Object.keys(parsed?.links ?? {}).length }
  if (settled) {
    if (manifestCache.size >= MAX_MANIFEST_CACHE) manifestCache.clear()
    manifestCache.set(path, entry)
  } else {
    manifestCache.delete(path)
  }
  return entry
}

export function verifiedFileMatch(path, stamp, digest) {
  const hit = verifiedFiles.get(path)
  return Boolean(hit && hit.stamp === stamp && hit.digest === digest)
}

export function rememberVerifiedFile(path, stamp, settled, digest) {
  if (settled) {
    if (verifiedFiles.size >= MAX_VERIFIED_FILES) verifiedFiles.clear()
    verifiedFiles.set(path, { stamp, digest })
  } else {
    verifiedFiles.delete(path)
  }
}

export function inspectPath(root, rel, dirCache, bigint = false) {
  const lastSlash = rel.lastIndexOf("/")
  if (lastSlash !== -1 && dirCache) {
    const base = root.endsWith(sep) ? root.slice(0, -1) : root
    const parent = `${base}${sep}${rel.slice(0, lastSlash)}`
    if (dirCache.has(parent)) {
      const stat = lstatSync(`${parent}${sep}${rel.slice(lastSlash + 1)}`, { bigint, throwIfNoEntry: false })
      if (stat?.isSymbolicLink()) return { linked: true, stat: undefined }
      return { linked: false, stat }
    }
  }
  const parts = rel.split("/")
  const leaf = parts.pop()
  let at = root
  for (const part of parts) {
    at = join(at, part)
    if (dirCache?.has(at)) continue
    const stat = lstatSync(at, { throwIfNoEntry: false })
    if (!stat) return { linked: false, stat: undefined }
    if (stat.isSymbolicLink()) return { linked: true, stat: undefined }
    if (stat.isDirectory()) dirCache?.add(at)
  }
  const stat = lstatSync(join(at, leaf), { bigint, throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) return { linked: true, stat: undefined }
  return { linked: false, stat }
}

export function regularFile(store, rel, dirCache) {
  let path = store
  const parts = rel.split("/")
  const file = parts.pop()
  for (const part of parts) {
    path = join(path, part)
    if (dirCache?.has(path)) continue
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return false
    dirCache?.add(path)
  }
  return lstatSync(join(path, file), { throwIfNoEntry: false })?.isFile()
}

export function linkOnPath(root, rel) {
  let at = root
  for (const part of rel.split("/")) {
    at = join(at, part)
    const stat = lstatSync(at, { throwIfNoEntry: false })
    if (stat === undefined) return false
    if (stat.isSymbolicLink()) return true
  }
  return false
}

export function insideCheckout(dir) {
  for (let at = existsSync(dir) ? realpathSync(dir) : resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true
    if (dirname(at) === at) return false
  }
}

const TEMPORARY = /^\.everyplace-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const writes = new AsyncLocalStorage()

export const unfinishedWrites = data => join(data, "unfinished-writes")

/** The store lock covers recovery and all writes, including nested apply and detach calls. */
export function noteWrites(journal, work) {
  if (writes.getStore()?.journal === journal) return work()
  removeUnfinished(journal)
  const state = { journal, started: false }
  function finish() {
    state.journal = undefined
    if (state.started) rmSync(journal, { force: true })
  }
  let result
  try {
    result = writes.run(state, work)
  } catch (error) {
    finish()
    throw error
  }
  if (result instanceof Promise) return result.finally(finish)
  finish()
  return result
}

/** Record the exact path before creation. Other writers can share the same folder. */
export function temporaryPath(folder) {
  const path = join(folder, `.everyplace-${randomUUID()}`)
  const state = writes.getStore()
  if (state?.journal) {
    if (!state.started) mkdirSync(dirname(state.journal), { recursive: true })
    appendFileSync(state.journal, `\n${JSON.stringify(resolve(path))}\n`, { mode: 0o600 })
    state.started = true
  }
  return path
}

function removeUnfinished(journal) {
  if (!existsSync(journal)) return
  for (const line of readFileSync(journal, "utf8").split("\n")) {
    if (!line) continue
    // A power cut or full disk may have truncated the last record.
    let path
    try { path = JSON.parse(line) } catch { continue }
    if (typeof path !== "string" || !isAbsolute(path) || !TEMPORARY.test(basename(path))) continue
    try {
      if (!lstatSync(path).isDirectory()) rmSync(path)
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
    }
  }
  rmSync(journal)
}

export function flushFolder(dir) {
  // Windows does not support opening a directory through Node's fs.open.
  if (process.platform === "win32") return
  const fd = openSync(dir, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export const flushParent = path => flushFolder(dirname(path))

export function writeDurableFile(path, text, mode, beforeRename) {
  writeFile(path, text, mode, beforeRename, true)
  flushParent(path)
}

/** `durable` flushes the file's bytes. The caller flushes the folder, once for all the files it writes there. */
export function writeFile(path, text, mode = 0o600, beforeRename, durable = false) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = temporaryPath(dirname(path))
  const fd = openSync(tmp, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, text)
      // Scripts from the server stay non-executable. Local files can keep their execute bits.
      if (mode !== 0o600) fchmodSync(fd, mode)
      if (durable) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    beforeRename?.()
    renameSync(tmp, path)
    verifiedFiles.delete(path)
    manifestCache.delete(path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** Saves a new file whole. One that is already there stays, and the call fails with EEXIST. */
export function createFile(path, text, mode) {
  const tmp = temporaryPath(dirname(path))
  try {
    writeFile(tmp, text, mode)
    linkSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}
