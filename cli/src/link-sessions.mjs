import { readdirSync, realpathSync, statSync, watch } from "node:fs"
import { open, readdir, readFile, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createSource, listSourceSessions, readSourceSessionTail } from "@agntn/sessions"
import { FleetlinkError } from "fleetlink"
import { startSpan } from "fleetlink/trace"
import { locations } from "./agent-files.mjs"
import { absent, antigravitySource, antigravitySummaries, readAntigravityHead } from "./antigravity-sessions.mjs"
import { mapConcurrent } from "./map-concurrent.mjs"
import { t3Threads } from "./t3-threads.mjs"
import { claudePool, ownPrefix } from "./files.mjs"

// The agent sessions on this computer as `everyplace link serve` shows them to paired devices.

const DAY = 24 * 60 * 60 * 1000
const RECENT = 50
const POSITIONS = 32 // transcripts whose read position outlives their watcher
const RACY_MS = 2000 // don't trust a directory mtime from the current filesystem tick
const TAIL_RACY_MS = 20 // don't cache a transcript stat from the current filesystem tick
const TAIL_CACHE_MAX = 48
const OLD_SUMMARY_MAX = 256
const FULL_SWEEP_MS = 5 * 60_000 // periodic full re-stat catches >7d sessions resumed in place
const FS_CONCURRENCY = 16
const STAT_BATCH = 256 // stats between two turns of the event loop
const HEAD_CHUNK = 64 * 1024
const SCAN_CHUNK = 64 * 1024
const GUARD_BYTES = 64
const LEGACY_PEEK = 4096
const LEGACY_SESSION = /^\s*\{\s*"session"\s*:\s*(\{[^{}]*\})/u
const TAIL_CHUNK_START = 256 * 1024
const TAIL_CHUNK_MAX = 4 * 1024 * 1024
const NEWLINE = 10
const cut = (text, max) => (text.length > max ? ownPrefix(text, max - 1) + "…" : text)
const safeId = id => typeof id === "string" && id.length > 0 && !id.includes("/") && !id.includes("\\") && id !== "." && id !== ".."

const lineSources = new Map()
function lineSource(tool) {
  let source = lineSources.get(tool)
  if (!source) {
    source = createSource(tool)
    lineSources.set(tool, source)
  }
  return source
}

// Keep the refresh for the whole lookup, including later batches of ids.
function oncePerTool(toolFiles, tool, load) {
  let pending = toolFiles?.get(tool)
  if (!pending) {
    pending = load()
    toolFiles?.set(tool, pending)
  }
  return pending
}

/** Stats every path in order, undefined for an absent one. A sweep of thousands costs far less CPU this way than through the thread pool. */
async function statAll(paths, skipped) {
  const missing = absent(skipped)
  const stats = []
  for (const path of paths) {
    try {
      stats.push(statSync(path))
    } catch (error) {
      stats.push(missing(error))
    }
    if (stats.length % STAT_BATCH === 0) await new Promise(resolve => setImmediate(resolve))
  }
  return stats
}

/**
 * Lists top-level Claude Code transcripts (`<projects>/<proj>/*.jsonl`), skipping `subagents/`
 * subtrees. Settled project directories reuse their filename list while their `mtime`/`ctime`
 * stay unchanged, and windowed polls (`since`) only re-stat files inside the window between
 * periodic full sweeps. Exposes `.locate(sessionId)` for O(1) lookup by session id.
 */
export function createClaudeFiles(projectsDirs, { fullSweepMs = FULL_SWEEP_MS, clock = Date.now } = {}) {
  const dirCache = new Map()
  const byId = new Map()
  let lastFullSweep = 0

  const dropFromIndex = (dir, names) => {
    for (const name of names) {
      const id = name.slice(0, -6)
      if (byId.get(id) === join(dir, name)) byId.delete(id)
    }
  }

  async function refreshDirs(now, skipped) {
    const projDirs = []
    const rootFiles = []

    const roots = await mapConcurrent(projectsDirs, FS_CONCURRENCY, async root => {
      const entries = await readdir(root, { withFileTypes: true }).catch(absent(skipped))
      return [root, entries ?? []]
    })
    for (const [root, entries] of roots) {
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (entry.name !== "subagents") projDirs.push(join(root, entry.name))
        } else if (entry.name.endsWith(".jsonl")) {
          const path = join(root, entry.name)
          rootFiles.push(path)
          byId.set(entry.name.slice(0, -6), path)
        }
      }
    }

    const seenDirs = new Set(projDirs)
    for (const [dir, cached] of dirCache) {
      if (!seenDirs.has(dir)) {
        dropFromIndex(dir, cached.files.keys())
        dirCache.delete(dir)
      }
    }

    const dirStats = await statAll(projDirs, skipped)
    const dirsToRead = []
    for (let i = 0; i < projDirs.length; i++) {
      const dir = projDirs[i]
      const ds = dirStats[i]
      if (!ds?.isDirectory()) {
        const cached = dirCache.get(dir)
        if (cached) dropFromIndex(dir, cached.files.keys())
        dirCache.delete(dir)
        continue
      }
      const cached = dirCache.get(dir)
      const fresh = cached
        && cached.settled
        && cached.dev === ds.dev
        && cached.ino === ds.ino
        && cached.mtimeMs === ds.mtimeMs
        && cached.ctimeMs === ds.ctimeMs
      if (!fresh) dirsToRead.push({ dir, ds, prev: cached?.files })
    }

    if (dirsToRead.length > 0) {
      await mapConcurrent(dirsToRead, FS_CONCURRENCY, async ({ dir, ds, prev }) => {
        const names = await readdir(dir).catch(absent(skipped))
        if (!names) {
          if (prev) dropFromIndex(dir, prev.keys())
          dirCache.delete(dir)
          return
        }
        const map = new Map()
        for (const name of names) {
          if (name.endsWith(".jsonl")) {
            map.set(name, prev?.get(name))
            byId.set(name.slice(0, -6), join(dir, name))
          }
        }
        if (prev) {
          for (const oldName of prev.keys()) {
            if (!map.has(oldName)) {
              const id = oldName.slice(0, -6)
              if (byId.get(id) === join(dir, oldName)) byId.delete(id)
            }
          }
        }
        const settled = now - ds.mtimeMs >= RACY_MS
        dirCache.set(dir, { dev: ds.dev, ino: ds.ino, mtimeMs: ds.mtimeMs, ctimeMs: ds.ctimeMs, settled, files: map })
      })
    }
    return rootFiles
  }

  async function files({ since, skipped } = {}) {
    const now = clock()
    const fullSweep = since === undefined || now - lastFullSweep >= fullSweepMs
    const rootFiles = await refreshDirs(now, skipped)

    const toStat = []
    for (const [dir, cached] of dirCache) {
      for (const [name, info] of cached.files) {
        if (fullSweep || !info || info.mtime >= since) toStat.push([dir, cached.files, name, join(dir, name)])
      }
    }
    const fileStats = await statAll(toStat.map(([, , , path]) => path), skipped)
    const rootStats = await statAll(rootFiles, skipped)
    for (let i = 0; i < toStat.length; i++) {
      const [dir, map, name, path] = toStat[i]
      const info = fileStats[i]
      if (!info?.isFile()) {
        map.delete(name)
        const id = name.slice(0, -6)
        if (byId.get(id) === path) byId.delete(id)
      } else {
        map.set(name, { size: info.size, mtime: info.mtimeMs })
        byId.set(name.slice(0, -6), join(dir, name))
      }
    }
    if (fullSweep) lastFullSweep = now

    const out = []
    for (const [dir, cached] of dirCache) {
      for (const [name, info] of cached.files) {
        if (info && (since === undefined || info.mtime >= since)) {
          out.push({ path: join(dir, name), sessionId: name.slice(0, -6), size: info.size, mtime: info.mtime })
        }
      }
    }
    for (let i = 0; i < rootFiles.length; i++) {
      const info = rootStats[i]
      if (info?.isFile() && (since === undefined || info.mtimeMs >= since)) {
        const path = rootFiles[i]
        out.push({ path, sessionId: basename(path).slice(0, -6), size: info.size, mtime: info.mtimeMs })
      }
    }
    return out.sort((a, b) => a.mtime - b.mtime)
  }

  files.locate = async function locate(sessionId, toolFiles) {
    if (!safeId(sessionId)) return undefined
    const check = async (path) => {
      const info = await stat(path).catch(absent())
      if (!info?.isFile()) {
        if (byId.get(sessionId) === path) byId.delete(sessionId)
        const cached = dirCache.get(dirname(path))
        cached?.files.delete(basename(path))
        return undefined
      }
      const cached = dirCache.get(dirname(path))
      if (cached) cached.files.set(basename(path), { size: info.size, mtime: info.mtimeMs })
      return { path, sessionId, size: info.size, mtime: info.mtimeMs }
    }

    const hit = byId.get(sessionId)
    if (hit) {
      const found = await check(hit)
      if (found) return found
    }
    await oncePerTool(toolFiles, "claude", () => refreshDirs(Date.now()))
    const after = byId.get(sessionId)
    return after ? check(after) : undefined
  }

  return files
}

function extractCodexSessionId(name) {
  return name.match(/rollout-[\dT-]+-(.+)\.jsonl?(?:\.zst)?$/)?.[1] ?? name.replace(/\.jsonl?(?:\.zst)?$/, "")
}

async function legacyCodexSessionId(path, name) {
  const fallback = extractCodexSessionId(name)
  let fh
  try {
    fh = await open(path, "r")
    const buf = Buffer.allocUnsafe(LEGACY_PEEK)
    const { bytesRead } = await fh.read(buf, 0, LEGACY_PEEK, 0)
    const head = buf.toString("utf8", 0, bytesRead)
    const match = LEGACY_SESSION.exec(head)
    if (match) {
      const session = JSON.parse(match[1])
      if (typeof session?.id === "string" && session.id) return session.id
      if (typeof session?.id === "number") return String(session.id)
    }
  } catch {
    // Fall through to full JSON parse below.
  } finally {
    await fh?.close()
  }
  try {
    const data = JSON.parse(await readFile(path, "utf8"))
    const id = data?.session?.id
    if (typeof id === "string" && id) return id
    if (typeof id === "number") return String(id)
  } catch {
    // Unparseable legacy rollout: fall back to filename id.
  }
  return fallback
}

function codexDateEndMs(parts) {
  if (parts.length === 1 && /^\d{4}$/.test(parts[0])) {
    return Date.UTC(Number(parts[0]) + 1, 0, 1)
  }
  if (parts.length === 2 && /^\d{4}$/.test(parts[0]) && /^\d{2}$/.test(parts[1])) {
    const month = Number(parts[1])
    if (month >= 1 && month <= 12) return Date.UTC(Number(parts[0]), month, 1)
  }
  if (parts.length === 3 && /^\d{4}$/.test(parts[0]) && /^\d{2}$/.test(parts[1]) && /^\d{2}$/.test(parts[2])) {
    const month = Number(parts[1])
    const day = Number(parts[2])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return Date.UTC(Number(parts[0]), month - 1, day + 1)
  }
  return undefined
}

/**
 * Lists Codex transcripts under `sessions/` and `archived_sessions/` with a settled-dir mtime cache,
 * skipping settled `YYYY`, `YYYY/MM`, and `YYYY/MM/DD` directories older than `since - 1d` between
 * periodic full sweeps. Exposes `.locate(sessionId)` for fast lookup by session id.
 */
export function createCodexFiles(sessionsDirs, { fullSweepMs = FULL_SWEEP_MS, clock = Date.now } = {}) {
  const dirCache = new Map()
  const byId = new Map()
  let lastFullSweep = 0

  const dropDirIndex = (dir, filesMap) => {
    for (const [name, info] of filesMap) {
      if (info?.sessionId && byId.get(info.sessionId) === join(dir, name)) byId.delete(info.sessionId)
    }
  }

  async function syncTree(now, skipBefore, skipped) {
    const seenDirs = new Set()
    const markSubtree = (dir) => {
      if (seenDirs.has(dir)) return
      seenDirs.add(dir)
      const cached = dirCache.get(dir)
      if (!cached) return
      for (const sub of cached.subdirs) markSubtree(sub.dir)
    }

    let level = sessionsDirs.map(dir => ({ dir, parts: [] }))
    while (level.length > 0) {
      const toCheck = []
      for (const node of level) {
        const cached = dirCache.get(node.dir)
        if (skipBefore !== undefined && cached?.settled && cached.dateEnd !== undefined && cached.dateEnd < skipBefore) {
          markSubtree(node.dir)
        } else {
          toCheck.push(node)
        }
      }
      if (toCheck.length === 0) break

      const stats = await statAll(toCheck.map(node => node.dir), skipped)
      const toRead = []
      const nextLevel = []
      for (let i = 0; i < toCheck.length; i++) {
        const node = toCheck[i]
        const ds = stats[i]
        const cached = dirCache.get(node.dir)
        if (!ds?.isDirectory()) {
          if (cached) {
            dropDirIndex(node.dir, cached.files)
            dirCache.delete(node.dir)
          }
          continue
        }
        seenDirs.add(node.dir)
        const fresh = cached
          && cached.settled
          && cached.dev === ds.dev
          && cached.ino === ds.ino
          && cached.mtimeMs === ds.mtimeMs
          && cached.ctimeMs === ds.ctimeMs
        if (fresh) {
          for (const sub of cached.subdirs) nextLevel.push(sub)
        } else {
          toRead.push({ node, ds, prev: cached?.files })
        }
      }

      if (toRead.length > 0) {
        const readSubdirs = await mapConcurrent(toRead, FS_CONCURRENCY, async ({ node, ds, prev }) => {
          const entries = await readdir(node.dir, { withFileTypes: true }).catch(absent(skipped))
          if (!entries) {
            if (prev) dropDirIndex(node.dir, prev)
            dirCache.delete(node.dir)
            return []
          }
          const names = new Set(entries.map(entry => entry.name))
          const subdirs = []
          const files = new Map()
          const legacyToResolve = []
          for (const entry of entries) {
            if (entry.isDirectory()) {
              subdirs.push({ dir: join(node.dir, entry.name), parts: [...node.parts, entry.name] })
              continue
            }
            const name = entry.name
            let format
            if (name.endsWith(".jsonl") || (name.endsWith(".jsonl.zst") && !names.has(name.slice(0, -4)))) format = "jsonl"
            else if (name.endsWith(".json")) format = "json"
            if (!format) continue
            const old = prev?.get(name)
            if (old && old.format === format) {
              files.set(name, old)
              byId.set(old.sessionId, join(node.dir, name))
            } else if (format === "jsonl") {
              const sessionId = extractCodexSessionId(name)
              files.set(name, { format, sessionId, size: undefined, mtime: undefined })
              byId.set(sessionId, join(node.dir, name))
            } else {
              legacyToResolve.push(name)
            }
          }
          for (const name of legacyToResolve) {
            const path = join(node.dir, name)
            const sessionId = await legacyCodexSessionId(path, name)
            files.set(name, { format: "json", sessionId, size: undefined, mtime: undefined })
            byId.set(sessionId, path)
          }
          if (prev) {
            for (const [oldName, oldInfo] of prev) {
              if (!files.has(oldName) && oldInfo?.sessionId && byId.get(oldInfo.sessionId) === join(node.dir, oldName)) {
                byId.delete(oldInfo.sessionId)
              }
            }
          }
          dirCache.set(node.dir, {
            dev: ds.dev,
            ino: ds.ino,
            mtimeMs: ds.mtimeMs,
            ctimeMs: ds.ctimeMs,
            settled: now - ds.mtimeMs >= RACY_MS,
            dateEnd: codexDateEndMs(node.parts),
            subdirs,
            files,
          })
          return subdirs
        })
        for (const list of readSubdirs) for (const sub of list) nextLevel.push(sub)
      }
      level = nextLevel
    }

    for (const [dir, cached] of dirCache) {
      if (!seenDirs.has(dir)) {
        dropDirIndex(dir, cached.files)
        dirCache.delete(dir)
      }
    }
  }

  async function files({ since, skipped } = {}) {
    const now = clock()
    const fullSweep = since === undefined || now - lastFullSweep >= fullSweepMs
    await syncTree(now, !fullSweep && since !== undefined ? since - DAY : undefined, skipped)

    const toStat = []
    for (const [dir, cached] of dirCache) {
      for (const [name, info] of cached.files) {
        if (fullSweep || !info || info.mtime === undefined || info.mtime >= since) {
          toStat.push([dir, cached.files, name, join(dir, name), info])
        }
      }
    }
    const fileStats = await statAll(toStat.map(([, , , path]) => path), skipped)
    for (let i = 0; i < toStat.length; i++) {
      const [, map, name, path, info] = toStat[i]
      const st = fileStats[i]
      if (!st?.isFile()) {
        map.delete(name)
        if (info?.sessionId && byId.get(info.sessionId) === path) byId.delete(info.sessionId)
      } else {
        map.set(name, { ...info, size: st.size, mtime: st.mtimeMs })
        byId.set(info.sessionId, path)
      }
    }
    if (fullSweep) lastFullSweep = now

    const out = []
    for (const [dir, cached] of dirCache) {
      for (const [name, info] of cached.files) {
        if (info?.mtime !== undefined && (since === undefined || info.mtime >= since)) {
          out.push({ path: join(dir, name), sessionId: info.sessionId, size: info.size, mtime: info.mtime })
        }
      }
    }
    return out.sort((a, b) => a.mtime - b.mtime)
  }

  files.locate = async function locate(sessionId, toolFiles) {
    if (!safeId(sessionId)) return undefined
    const check = async (path) => {
      const info = await stat(path).catch(absent())
      if (!info?.isFile()) {
        if (byId.get(sessionId) === path) byId.delete(sessionId)
        dirCache.get(dirname(path))?.files.delete(basename(path))
        return undefined
      }
      const cached = dirCache.get(dirname(path))
      const entry = cached?.files.get(basename(path))
      if (entry) cached.files.set(basename(path), { ...entry, size: info.size, mtime: info.mtimeMs })
      return { path, sessionId, size: info.size, mtime: info.mtimeMs }
    }

    const hit = byId.get(sessionId)
    if (hit) {
      const found = await check(hit)
      if (found) return found
    }
    await oncePerTool(toolFiles, "codex", () => syncTree(Date.now()))
    const after = byId.get(sessionId)
    return after ? check(after) : undefined
  }

  return files
}

/**
 * Reads a plain `.jsonl` transcript backwards from `endOffset` in growing chunks until at least
 * `limit` messages are parsed through `source.lines()`. Splits on raw `0x0a` bytes before UTF-8
 * decoding so multi-byte characters split across chunk boundaries stay intact.
 */
export async function readJsonlTail(tool, source, path, { limit, endOffset, mtime, chunkStart = TAIL_CHUNK_START }) {
  if (endOffset <= 0) return { messages: [], total: 0, complete: true }
  const fh = await open(path, "r")
  try {
    let pos = endOffset
    let chunkSize = chunkStart
    let carry = []
    const lineChunks = []
    const msgChunks = []
    let collected = 0
    const target = tool === "codex" ? limit + 1 : limit
    const file = { path, mtime }

    const decodeCarry = (prefix) => {
      if (carry.length === 0) return prefix.toString("utf8")
      const parts = [prefix]
      for (let i = carry.length - 1; i >= 0; i--) parts.push(carry[i])
      carry = []
      return Buffer.concat(parts).toString("utf8")
    }

    const parseCodex = () => {
      const combined = []
      const parser = source.lines(file, {})
      for (let c = lineChunks.length - 1; c >= 0; c--) {
        for (const line of lineChunks[c]) {
          const message = parser.take(line)
          if (message) combined.push(message)
        }
      }
      return combined
    }

    while (pos > 0) {
      const start = Math.max(0, pos - chunkSize)
      const len = pos - start
      const buf = Buffer.allocUnsafe(len)
      let filled = 0
      while (filled < len) {
        const { bytesRead } = await fh.read(buf, filled, len - filled, start + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      const chunk = filled === len ? buf : buf.subarray(0, filled)
      const firstNl = chunk.indexOf(NEWLINE)
      const lines = []

      if (firstNl === -1) {
        if (start === 0) {
          const line = decodeCarry(chunk)
          if (line.length > 0) lines.push(line)
        } else {
          carry.push(chunk)
        }
      } else {
        const lastNl = chunk.lastIndexOf(NEWLINE)
        if (start === 0) {
          const first = chunk.subarray(0, firstNl).toString("utf8")
          if (first.length > 0) lines.push(first)
        }
        for (let from = firstNl + 1; from <= lastNl;) {
          const cutAt = chunk.indexOf(NEWLINE, from)
          if (cutAt === -1 || cutAt > lastNl) break
          if (cutAt > from) lines.push(chunk.subarray(from, cutAt).toString("utf8"))
          from = cutAt + 1
        }
        const suffix = chunk.subarray(lastNl + 1)
        if (suffix.length > 0 || carry.length > 0) {
          const last = decodeCarry(suffix)
          if (last.length > 0) lines.push(last)
        }
        if (start > 0 && firstNl > 0) {
          carry = [chunk.subarray(0, firstNl)]
        }
      }

      if (lines.length > 0) {
        const parser = source.lines(file, {})
        const parsed = []
        for (const line of lines) {
          const message = parser.take(line)
          if (message) parsed.push(message)
        }
        if (tool === "codex") lineChunks.push(lines)
        msgChunks.push(parsed)
        collected += parsed.length
      }

      pos = start
      chunkSize = Math.min(chunkSize * 2, TAIL_CHUNK_MAX)

      if (collected >= target) {
        if (tool !== "codex") break
        const combined = parseCodex()
        collected = combined.length
        const firstKept = combined[combined.length - limit]
        if (combined.length >= target && (pos === 0 || firstKept.role !== "user" || combined[0].timestamp < firstKept.timestamp)) {
          return { messages: combined.slice(-limit), total: combined.length, complete: pos === 0 }
        }
      }
    }

    if (tool === "codex" && lineChunks.length > 1) {
      const combined = parseCodex()
      return { messages: combined.slice(-limit), total: combined.length, complete: pos === 0 }
    }

    const all = []
    for (let c = msgChunks.length - 1; c >= 0; c--) {
      for (const message of msgChunks[c]) all.push(message)
    }
    return { messages: all.slice(-limit), total: all.length, complete: pos === 0 }
  } finally {
    await fh.close()
  }
}

function decodePositionOffset(position, maxSize) {
  if (typeof position !== "string") return undefined
  try {
    const parsed = JSON.parse(Buffer.from(position, "base64url").toString("utf8"))
    const offset = parsed?.offset
    if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 && offset <= maxSize) return offset
  } catch {
    // Unknown position format: fall back to full resume.
  }
  return undefined
}

/**
 * Reads the first `limit` messages from a plain `.jsonl` transcript in growing chunks starting at
 * 64 KB without walking directories or touching subagent folders.
 */
export async function readJsonlHead(source, file, { limit = HEAD, chunkStart = HEAD_CHUNK } = {}) {
  let fh
  try {
    fh = await open(file.path, "r")
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return []
    throw error
  }
  try {
    const parser = source.lines({ path: file.path, mtime: file.mtime }, {})
    const messages = []
    let pos = 0
    let chunkSize = chunkStart
    let carry = []

    while (messages.length < limit) {
      const buf = Buffer.allocUnsafe(chunkSize)
      const { bytesRead } = await fh.read(buf, 0, chunkSize, pos)
      if (bytesRead === 0) break
      const chunk = bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead)
      pos += bytesRead
      let from = 0
      for (let cutAt = chunk.indexOf(NEWLINE, from); cutAt !== -1; cutAt = chunk.indexOf(NEWLINE, from)) {
        const piece = chunk.subarray(from, cutAt)
        const line = carry.length > 0
          ? Buffer.concat([...carry, piece]).toString("utf8")
          : piece.toString("utf8")
        carry = []
        from = cutAt + 1
        if (line.length > 0) {
          const message = parser.take(line)
          if (message) {
            messages.push(message)
            if (messages.length === limit) return messages
          }
        }
      }
      if (from < chunk.length) carry.push(Buffer.from(chunk.subarray(from)))
      chunkSize = Math.min(chunkSize * 2, TAIL_CHUNK_MAX)
    }

    if (messages.length < limit && carry.length > 0) {
      const last = Buffer.concat(carry).toString("utf8")
      if (last.length > 0) {
        const message = parser.take(last)
        if (message) messages.push(message)
      }
    }
    return messages
  } finally {
    await fh.close()
  }
}

/**
 * Streams a plain `.jsonl` byte range `[start, end)` through `source.lines()`, returning message
 * counts, the last `limit` messages, the last newline-aligned `endOffset`, the 64-byte `guard`
 * ending at `endOffset`, and `parser.save()` at `endOffset`.
 */
async function scanJsonlHandle(fh, source, path, { start, end, mtime, native, state, initialGuard, limit }) {
  const parser = source.lines({ path, mtime }, state ? { state } : {})
  const ring = limit > 0 ? Array.from({ length: limit }) : []
  let ringHead = 0
  let ringLen = 0
  const pushMessage = (message) => {
    if (limit <= 0) return
    ring[ringHead] = message
    ringHead = (ringHead + 1) % limit
    if (ringLen < limit) ringLen += 1
  }

  let pos = start
  let endOffset = start
  let guard = initialGuard ?? Buffer.alloc(0)
  let completeTotal = 0
  let carry = []
  const buf = Buffer.allocUnsafe(SCAN_CHUNK)

  while (pos < end) {
    const want = Math.min(SCAN_CHUNK, end - pos)
    const { bytesRead } = await fh.read(buf, 0, want, pos)
    if (bytesRead === 0) break
    const chunk = buf.subarray(0, bytesRead)
    const chunkStart = pos
    pos += bytesRead

    const lastNl = chunk.lastIndexOf(NEWLINE)
    if (lastNl === -1) {
      carry.push(Buffer.from(chunk))
      continue
    }

    const doneLen = lastNl + 1
    if (doneLen >= GUARD_BYTES) {
      guard = Buffer.from(chunk.subarray(doneLen - GUARD_BYTES, doneLen))
    } else {
      const combined = Buffer.concat([guard, ...carry, chunk.subarray(0, doneLen)])
      guard = Buffer.from(combined.subarray(-GUARD_BYTES))
    }
    endOffset = chunkStart + doneLen

    let from = 0
    for (let cutAt = chunk.indexOf(NEWLINE, from); cutAt !== -1 && cutAt <= lastNl; cutAt = chunk.indexOf(NEWLINE, from)) {
      const piece = chunk.subarray(from, cutAt)
      const line = carry.length > 0
        ? Buffer.concat([...carry, piece]).toString("utf8")
        : piece.toString("utf8")
      carry = []
      from = cutAt + 1
      if (line.length > 0) {
        const message = parser.take(line)
        if (message && message.sessionId === native) {
          completeTotal += 1
          pushMessage(message)
        }
      }
    }
    if (doneLen < chunk.length) carry.push(Buffer.from(chunk.subarray(doneLen)))
  }

  const parserState = parser.save?.()
  let total = completeTotal
  if (carry.length > 0) {
    const last = Buffer.concat(carry).toString("utf8")
    if (last.length > 0) {
      const message = parser.take(last)
      if (message && message.sessionId === native) {
        total += 1
        pushMessage(message)
      }
    }
  }

  const messages = []
  if (ringLen > 0) {
    const startIdx = ringLen < limit ? 0 : ringHead
    for (let i = 0; i < ringLen; i++) messages.push(ring[(startIdx + i) % limit])
  }
  return { total, completeTotal, endOffset, guard, parserState, messages }
}

function setLru(map, key, value, max) {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value)
}

function settledStat(info) {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const racyNs = BigInt(TAIL_RACY_MS) * 1_000_000n
  return nowNs - info.mtimeNs > racyNs && nowNs - info.ctimeNs > racyNs
}

function summarySignature({ tool, file }) {
  // Antigravity titles and folders live in a separate database.
  if (tool === "antigravity") return null
  return typeof file.size === "number" && typeof file.mtime === "number" ? `${file.size}:${file.mtime}` : null
}

const versionFields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"]
const sameVersion = (info, other) => other && versionFields.every(key => info[key] === other[key])
const transcriptVersion = path => stat(path, { bigint: true }).catch(() => undefined)

async function readTail(found, limit, reads) {
  const { tool, source, path, native } = found
  if (tool === "antigravity" && typeof source.tail === "function") {
    const read = await source.tail(path, limit)
    return read && { total: read.total, messages: read.messages.map(shapeMessage) }
  }
  const { tailCache, pending } = reads
  const info = await transcriptVersion(path)
  if (!info) {
    tailCache.delete(path)
    return undefined
  }
  const cachedTail = tailCache.get(path)
  if (sameVersion(info, cachedTail?.info)) {
    if (cachedTail.limit >= limit) {
      setLru(tailCache, path, cachedTail, TAIL_CACHE_MAX)
      return { total: cachedTail.total, messages: structuredClone(cachedTail.shapedMessages.slice(-limit)) }
    }
  } else if (cachedTail) {
    tailCache.delete(path)
  }

  const key = JSON.stringify([tool, native, path, limit, ...versionFields.map(field => String(info[field]))])
  const shared = pending.get(key)
  if (shared) return structuredClone(await shared)
  const read = readTranscript(found, limit, reads, info)
  pending.set(key, read)
  try {
    return await read
  } finally {
    pending.delete(key)
  }
}

async function readTranscript({ tool, source, path, native, file }, limit, { counts, tailCache }, info) {
  const settled = settledStat(info)
  const isCurrent = async () => sameVersion(info, await transcriptVersion(path))
  const finish = (total, rawMessages, unchanged) => {
    const shaped = rawMessages.map(shapeMessage)
    if (settled && unchanged) {
      setLru(tailCache, path, { info, total, limit, shapedMessages: structuredClone(shaped) }, TAIL_CACHE_MAX)
    }
    return { total, messages: shaped.slice(-limit) }
  }

  const full = () => readSourceSessionTail(near(tool, file ?? { path, sessionId: native }), native, { limit })
  if ((tool !== "claude" && tool !== "codex") || !path.endsWith(".jsonl")) {
    const read = await full()
    return read && finish(read.total, read.messages, await isCurrent())
  }

  const parserSource = typeof source?.lines === "function" ? source : lineSource(tool)
  const size = Number(info.size)
  const mtime = Number(info.mtimeNs) / 1e6
  const cached = counts.get(path)

  if (sameVersion(info, cached?.info)) {
    const tail = await readJsonlTail(tool, parserSource, path, { limit, endOffset: size, mtime })
    if (await isCurrent()) {
      setLru(counts, path, cached, 200)
      return finish(cached.total, tail.messages, true)
    }
  }

  if (
    cached
    && info.dev === cached.info.dev
    && info.ino === cached.info.ino
    && info.size > cached.info.size
    && cached.endOffset > 0
    && cached.guard.length > 0
  ) {
    let fh
    try {
      fh = await open(path, "r")
      const guardBuf = Buffer.allocUnsafe(cached.guard.length)
      const { bytesRead } = await fh.read(guardBuf, 0, cached.guard.length, cached.endOffset - cached.guard.length)
      if (bytesRead === cached.guard.length && guardBuf.equals(cached.guard)) {
        const delta = await scanJsonlHandle(fh, parserSource, path, {
          start: cached.endOffset,
          end: size,
          mtime,
          native,
          state: cached.parserState,
          initialGuard: cached.guard,
          limit,
        })
        await fh.close()
        fh = undefined
        const total = cached.completeTotal + delta.total
        const completeTotal = cached.completeTotal + delta.completeTotal
        const messages = delta.messages.length >= limit
          ? delta.messages.slice(-limit)
          : (await readJsonlTail(tool, parserSource, path, { limit, endOffset: size, mtime })).messages
        if (await isCurrent()) {
          setLru(counts, path, {
            info,
            endOffset: delta.endOffset,
            guard: delta.guard,
            parserState: delta.parserState,
            completeTotal,
            total,
          }, 200)
          return finish(total, messages, true)
        }
      }
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined
      throw error
    } finally {
      await fh?.close()
    }
  }

  let fh
  try {
    fh = await open(path, "r")
    const scanned = await scanJsonlHandle(fh, parserSource, path, { start: 0, end: size, mtime, native, limit })
    const unchanged = await isCurrent()
    if (info.size > TAIL_CHUNK_START && unchanged) {
      setLru(counts, path, {
        info,
        endOffset: scanned.endOffset,
        guard: scanned.guard,
        parserState: scanned.parserState,
        completeTotal: scanned.completeTotal,
        total: scanned.total,
      }, 200)
    }
    return finish(scanned.total, scanned.messages, unchanged)
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined
    throw error
  } finally {
    await fh?.close()
  }
}

async function readRecent(tool, source, path, limit) {
  if (tool === "antigravity" && typeof source.tail === "function") {
    const tailed = await source.tail(path, limit)
    return { messages: tailed.messages, position: tailed.position, restarted: false }
  }
  if ((tool !== "claude" && tool !== "codex") || !path.endsWith(".jsonl")) {
    return source.resume(path)
  }
  const parserSource = typeof source?.lines === "function" ? source : lineSource(tool)
  const initial = await stat(path).catch(() => undefined)
  if (!initial || initial.size <= TAIL_CHUNK_START) return source.resume(path)
  const end = await source.resume(path, { from: "end" })
  const after = await stat(path).catch(() => undefined)
  const offset = after && decodePositionOffset(end.position, after.size)
  if (offset === undefined) return source.resume(path)
  const tail = await readJsonlTail(tool, parserSource, path, { limit, endOffset: offset, mtime: after.mtimeMs })
  return { messages: tail.messages, position: end.position, restarted: false }
}

/**
 * Multiplexes `fs.watch(dir)` across sessions in the same folder: one OS watcher per directory
 * dispatching by basename (and its `-wal`/`-journal` sidecars, ignoring `-shm`), closing the
 * underlying watcher when the last subscriber leaves.
 */
export function createDirWatcher(watchFn = watch) {
  const dirs = new Map()

  const dispatch = (byBase, name) => {
    if (!name || name.endsWith("-shm")) return
    const exact = byBase.get(name)
    if (exact) for (const cb of exact) cb()
    if (name.endsWith("-wal")) {
      const wal = byBase.get(name.slice(0, -4))
      if (wal) for (const cb of wal) cb()
    } else if (name.endsWith("-journal")) {
      const journal = byBase.get(name.slice(0, -8))
      if (journal) for (const cb of journal) cb()
    }
  }

  return {
    watch(filePath, cb) {
      const dir = dirname(filePath)
      const base = basename(filePath)
      let entry = dirs.get(dir)
      if (!entry) {
        const byBase = new Map()
        const watcher = watchFn(dir, (_, name) => dispatch(byBase, name))
        entry = { watcher, byBase, refs: 0 }
        dirs.set(dir, entry)
      }
      let set = entry.byBase.get(base)
      if (!set) {
        set = new Set()
        entry.byBase.set(base, set)
      }
      set.add(cb)
      entry.refs += 1

      let closed = false
      return () => {
        if (closed) return
        closed = true
        const current = entry.byBase.get(base)
        if (current) {
          current.delete(cb)
          if (current.size === 0) entry.byBase.delete(base)
        }
        if (--entry.refs === 0) {
          dirs.delete(dir)
          entry.watcher.close()
        }
      }
    },
    dirs: () => dirs.size,
  }
}

/** Every Claude Code `projects` folder: the home one and one per Teleproxy account, each listed once. */
function claudeProjects(env, where, skipped) {
  const accounts = join(claudePool(where.home, env), "claude")
  const home = locations("claude", where.home, env).home
  const dirs = [join(home, "projects")]
  try {
    for (const name of readdirSync(accounts)) dirs.push(join(accounts, name, "projects"))
  } catch (error) {
    absent(skipped)(error)
  }
  const projects = []
  for (const dir of dirs) {
    try {
      projects.push(realpathSync(dir))
    } catch (error) {
      absent(skipped)(error)
    }
  }
  // An empty paths array would make the reader scan the process's own Claude profile.
  return projects.length ? [...new Set(projects)] : [join(home, "projects")]
}

/** Where the transcripts live. */
export function sessionSources(env, where) {
  const codexHome = locations("codex", where.home, env).home
  const denied = []
  const claudeDirs = claudeProjects(env, where, denied)
  const codexDirs = [join(codexHome, "sessions"), join(codexHome, "archived_sessions")]
  const claude = createSource("claude", { paths: claudeDirs })
  const claudeFiles = createClaudeFiles(claudeDirs)
  claude.files = async options => {
    if (denied.length) {
      denied.length = 0
      const roots = claudeProjects(env, where, denied)
      claudeDirs.splice(0, claudeDirs.length, ...roots)
      options?.skipped?.push(...denied)
    }
    return claudeFiles(options)
  }
  claude.locate = claudeFiles.locate
  const codex = createSource("codex", { paths: codexDirs })
  const codexFiles = createCodexFiles(codexDirs)
  codex.files = codexFiles
  codex.locate = codexFiles.locate
  return {
    claude,
    codex,
    antigravity: antigravitySource(join(where.home, ".gemini", "antigravity-cli")),
  }
}

/** One transcript message as devices get it: text, tool calls with a short input, tool results cut short. */
function shapeMessage(message) {
  const of = type => message.blocks.filter(block => block.type === type)
  return {
    role: message.role,
    at: message.timestamp,
    text: of("text").map(block => block.text).join("\n\n"),
    tools: of("tool_call").map(block => ({ id: block.toolCallId, name: block.toolName, input: cut(block.toolInput ?? "", 200) })),
    results: of("tool_result").map(block => ({ id: block.toolCallId, text: cut(block.text ?? "", 500), error: Boolean(block.isError) })),
  }
}

function parseId(id) {
  const [, tool, native] = /^(claude|codex|antigravity):(.+)$/.exec(String(id)) ?? []
  if (!tool) throw new FleetlinkError("invalid_request", "Use a session id from sessions.list.")
  return { tool, native }
}

const MAX_IDS = 50 // sessions one `sessions.list` may ask for by id
const HEAD = 20 // messages read from the top of a new session file for its first prompt and folder
const IO_CONCURRENCY = 12

/** A source over one session file's folder, so finding the session does not walk every account. An Antigravity conversation reads only its own file already. */
const near = (tool, file) => tool === "antigravity" ? antigravitySource(dirname(dirname(file.path))) : createSource(tool, { paths: [dirname(file.path)] })

/**
 * The title and folder a listing shows, from the library's summary of the session's first messages.
 * Cloned because the library's title can be a slice that keeps the whole first prompt in memory.
 */
const summary = session => structuredClone({ title: session.title ?? session.snippet ?? null, folder: session.cwd ?? null })

/** Session files, not the subagent transcripts Claude Code keeps beside them. */
const sessionFile = file => basename(file.path).includes(file.sessionId) && basename(dirname(file.path)) !== "subagents"

async function readHead(tool, file, toolSource) {
  if ((tool === "claude" || tool === "codex") && file.path.endsWith(".jsonl")) {
    const parserSource = typeof toolSource?.lines === "function" ? toolSource : lineSource(tool)
    return readJsonlHead(parserSource, file, { limit: HEAD })
  }
  const messages = []
  for await (const message of near(tool, file).read({ sessionId: file.sessionId })) {
    messages.push(message)
    if (messages.length === HEAD) break
  }
  return messages
}

/**
 * First prompts and folders from the top of each file, through the library's own listing. Listing
 * whole sources reads every message of every active file, gigabytes on a busy computer. A file that
 * cannot be read is added to `skipped`.
 */
async function heads(tool, files, toolSource, skipped) {
  if (files.length === 0) return []
  if (tool === "antigravity") {
    const byDir = new Map()
    for (const file of files) {
      const dataDir = dirname(dirname(file.path))
      let group = byDir.get(dataDir)
      if (!group) {
        group = []
        byDir.set(dataDir, group)
      }
      group.push(file)
    }
    const satisfied = []
    const fallback = []
    for (const [dataDir, group] of byDir) {
      const metaMap = antigravitySummaries(dataDir, group.map(file => file.sessionId))
      for (const file of group) {
        const meta = metaMap.get(file.sessionId)
        if (meta?.title) {
          satisfied.push({ id: file.sessionId, title: meta.title, ...(meta.cwd && { cwd: meta.cwd }) })
        } else {
          fallback.push({ file, context: meta ?? {} })
        }
      }
    }
    if (fallback.length === 0) return satisfied
    const source = {
      name: tool,
      available: () => true,
      async *read() {
        for (const { file, context } of fallback) {
          yield* readAntigravityHead(file.path, { context, limit: HEAD, skipped })
        }
      },
    }
    const fromFiles = (await listSourceSessions(source, 0, fallback.length)).sessions
    return [...satisfied, ...fromFiles]
  }

  const source = {
    name: tool,
    available: () => true,
    async *read() {
      for (let i = 0; i < files.length; i += IO_CONCURRENCY) {
        const chunk = files.slice(i, i + IO_CONCURRENCY)
        const batches = await Promise.all(chunk.map(file => readHead(tool, file, toolSource).catch((error) => {
          skipped.push(error)
          return []
        })))
        for (const batch of batches) yield* batch
      }
    },
  }
  return (await listSourceSessions(source, 0, files.length)).sessions
}

/**
 * Recent sessions from a cache, transcript tails, and one file watcher per watched session. The cache
 * is checked every `pollMs` while a device is subscribed to `sessions`, and a read by that device
 * answers from the cache while the check runs behind it. With nobody subscribed, a read checks it
 * first when the last check is older than that. `retain` and `release` count the
 * subscribers of a topic. `sendable` names how a listed session takes a message, or null.
 */
export function createSessions({ sources, events, recorder, logger, t3Dir, sendable, windowMs = 7 * DAY, perTool = 200, pollMs = 15_000 }) {
  const cache = { sessions: [], byId: new Map(), paths: new Map(), checkedAt: 0 }
  const summaries = new Map()
  const oldSummaries = new Map()
  const reads = { counts: new Map(), tailCache: new Map(), pending: new Map() }
  let recent = new Map()
  let stamp
  let running
  let endedAt = 0 // the last refresh, failed ones too, so a broken source is not walked again on every read
  let listeners = 0
  let untitled = [] // why the listed sessions without a title could not be read
  let reported = "" // the last count and reasons in the log, so a check repeats them only when they change
  let owed = false // subscribers were answered from an old list, or a check failed, and have not heard from a check since
  let timer
  const watchers = new Map()
  const dirWatcher = createDirWatcher()
  // Where the last watcher of a transcript stopped reading and the messages it held, if it read them, newest path last.
  const positions = new Map()
  const remember = (path, w) => {
    positions.delete(path)
    positions.set(path, { position: w.position, recent: w.recent })
    if (positions.size > POSITIONS) positions.delete(positions.keys().next().value)
  }

  /**
   * The newest session file per id, at most `perTool` per tool, touched within the window. A tool that
   * cannot be listed keeps the files it had, and `failures` says why. `skipped` holds the paths in it
   * that this user cannot open.
   */
  async function recentFiles() {
    const since = Date.now() - windowMs
    const entries = Object.entries(sources)
    const failures = []
    const skipped = []
    const lists = await Promise.all(entries.map(([tool, source]) => source.files({ since, skipped }).catch(error => {
      failures.push(`${tool}: ${error.message}`)
      return [...recent.values()].filter(file => file.tool === tool)
    })))
    const found = new Map()
    for (let i = 0; i < entries.length; i++) {
      const [tool] = entries[i]
      const files = lists[i].filter(file => file.mtime >= since && sessionFile(file)).sort((a, b) => b.mtime - a.mtime)
      let kept = 0
      for (const file of files) {
        const id = `${tool}:${file.sessionId}`
        if (found.has(id)) continue
        found.set(id, { ...file, tool })
        if (++kept === perTool) break
      }
    }
    return { found, failures, skipped }
  }

  /** T3's thread per native session id. While its database cannot be read, the ones already listed. */
  function threadsOf(ids, failures) {
    try {
      return { threads: t3Threads(t3Dir, ids), unknown: false }
    } catch (error) {
      failures.push(`t3: ${error.message}`)
      const threads = new Map(cache.sessions.filter(session => session.t3).map(session => [parseId(session.id).native, session.t3]))
      return { threads, unknown: true }
    }
  }

  function warnSkipped(skipped) {
    logger.warn({ link: { event: "sessions_skipped", count: skipped.length, message: skipped.slice(0, 5).map(error => error.message).join("; ") } })
  }

  async function relist(threads) {
    untitled = []
    const tools = Object.keys(sources)
    const listed = await Promise.all(tools.map(async tool => {
      const fresh = [...recent.values()].filter(file => file.tool === tool && !summaries.has(`${tool}:${file.sessionId}`))
      return [tool, await heads(tool, fresh, sources[tool], untitled)]
    }))
    for (const [tool, sessions] of listed) {
      for (const session of sessions) summaries.set(`${tool}:${session.id}`, summary(session))
    }
    for (const id of summaries.keys()) if (!recent.has(id)) summaries.delete(id)
    cache.sessions = [...recent].map(([id, file]) => ({
      id, tool: file.tool, title: null, folder: null, ...summaries.get(id), lastActivity: file.mtime,
      ...(threads.has(file.sessionId) && { t3: threads.get(file.sessionId) }),
    })).sort((a, b) => b.lastActivity - a.lastActivity)
    cache.byId = new Map(cache.sessions.map(session => [session.id, session]))
    cache.paths = new Map([...recent].map(([id, file]) => [id, file.path]))
  }

  /** T3 can switch providers or delete a thread without touching either transcript. */
  function refresh(parent) {
    running ??= (async () => {
      const span = startSpan(recorder, { parent, hop: "handler", name: "sessions.refresh" })
      try {
        const { found, failures, skipped } = await recentFiles()
        recent = found
        const files = [...recent.values()]
        const { threads, unknown } = threadsOf(files.map(file => file.sessionId), failures)
        const next = JSON.stringify([unknown, files.map(file => [file.path, file.size, file.mtime, threads.get(file.sessionId)])])
        let changed = false
        const unread = untitled.length
        if (next !== stamp || unread > 0) {
          await relist(threads)
          cache.unknown = unknown
          changed = stamp !== undefined && (next !== stamp || untitled.length < unread)
          stamp = next
          span.annotate({ relisted: true, sessions: cache.sessions.length })
        }
        skipped.push(...untitled)
        const report = skipped.map(error => error.message).join()
        if (skipped.length > 0 && report !== reported) warnSkipped(skipped)
        reported = report
        const failed = failures.length > 0
        if (failed) logger.warn({ link: { event: "sessions_refresh_failed", message: failures.join("; ") } })
        else cache.checkedAt = Date.now()
        if (changed || (owed && !failed)) {
          events.append("sessions", { type: "changed" }, { trace: span.context })
        }
        owed = failed
        span.end(failed ? "internal_error" : undefined)
      } catch (error) {
        span.end("internal_error")
        owed = true
        logger.warn({ link: { event: "sessions_refresh_failed", message: error.message } })
      } finally {
        endedAt = Date.now()
        running = undefined
      }
    })()
    return running
  }

  /** Resolves once the cache is at most `pollMs` old. Readers that find it older share one refresh. */
  const current = parent => (Date.now() - endedAt >= pollMs ? refresh(parent) : undefined)
  void current()

  /** The recent sessions, or with `ids` those sessions wherever they are, however old. */
  async function list({ sinceMs = 0, limit = 50, ids } = {}, ctx) {
    const span = startSpan(recorder, { parent: ctx?.trace, hop: "handler", name: "sessions.cache.read" })
    const checking = current(ctx?.trace)
    // A device watching the list gets the cached one at once, and hears `changed` when the check ends.
    if (checking && ids === undefined && listeners > 0 && cache.checkedAt > 0) owed = true
    else await checking
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_IDS || ids.some(id => typeof id !== "string"))) {
      throw new FleetlinkError("invalid_request", `ids is a list of at most ${MAX_IDS} session ids.`)
    }
    const found = ids
      ? await lookUp(ids)
      : cache.sessions.filter(session => session.lastActivity >= sinceMs).slice(0, Math.max(1, limit)).map(session => ({ ...session, path: cache.paths.get(session.id) }))
    const describe = sendable.batch?.() ?? sendable
    const sessions = found.map(({ path, unknown = cache.unknown, ...session }) => ({
      ...session,
      send: unknown && !session.t3 ? null : describe({ ...session, path }),
    }))
    span.end()
    return { sessions, cachedAt: cache.checkedAt, ageMs: Date.now() - cache.checkedAt, windowMs }
  }

  async function resolveOldSummaries(located) {
    const out = new Map()
    const byTool = new Map()
    const foundById = new Map()
    for (const found of located) {
      const id = `${found.tool}:${found.native}`
      foundById.set(id, found)
      const sig = summarySignature(found)
      const cached = sig !== null ? oldSummaries.get(found.path) : undefined
      if (cached && cached.sig === sig) {
        setLru(oldSummaries, found.path, cached, OLD_SUMMARY_MAX)
        out.set(id, cached.summary)
        continue
      }
      if (cached) oldSummaries.delete(found.path)
      let group = byTool.get(found.tool)
      if (!group) {
        group = []
        byTool.set(found.tool, group)
      }
      group.push(found.file)
    }
    if (byTool.size > 0) {
      const skipped = []
      const listed = await Promise.all([...byTool].map(async ([tool, files]) => [tool, await heads(tool, files, sources[tool], skipped)]))
      if (skipped.length > 0) warnSkipped(skipped)
      for (const [tool, sessions] of listed) {
        for (const session of sessions) {
          const id = `${tool}:${session.id}`
          const meta = summary(session)
          out.set(id, meta)
          const found = foundById.get(id)
          if (found && meta.title !== null) {
            const sig = summarySignature(found)
            if (sig !== null) setLru(oldSummaries, found.path, { sig, summary: meta }, OLD_SUMMARY_MAX)
          }
        }
      }
    }
    return out
  }

  /** Resolves requested ids in batches per tool and one T3 lookup, preserving input and duplicate order. */
  async function lookUp(ids) {
    await current()
    if (ids.length === 0) return []
    const resolved = new Map()
    const missIds = []
    const seenMiss = new Set()
    for (const id of ids) {
      const session = cache.byId.get(id)
      if (session) {
        if (!resolved.has(id)) resolved.set(id, { ...session, path: cache.paths.get(id) })
      } else if (!seenMiss.has(id)) {
        parseId(id)
        seenMiss.add(id)
        missIds.push(id)
      }
    }
    if (missIds.length > 0) {
      const toolFiles = new Map()
      const located = (await mapConcurrent(missIds, IO_CONCURRENCY, id => locate(id, toolFiles, false))).filter(Boolean)
      if (located.length > 0) {
        const metaById = await resolveOldSummaries(located)
        const { threads, unknown } = threadsOf([...new Set(located.map(item => item.native))], [])
        for (const found of located) {
          const id = `${found.tool}:${found.native}`
          const thread = threads.get(found.native)
          resolved.set(id, {
            unknown,
            id,
            tool: found.tool,
            title: null,
            folder: null,
            ...metaById.get(id),
            lastActivity: found.file.mtime,
            ...(thread && { t3: thread }),
            path: found.path,
          })
        }
      }
    }
    const out = []
    for (const id of ids) {
      const item = resolved.get(id)
      if (item) out.push({ ...item })
    }
    return out
  }

  /** A session with its transcript path: the listed one, or one older than the list read from its file. */
  async function entry(id, toolFiles) {
    await current()
    const session = cache.byId.get(id)
    if (session) {
      const { native } = parseId(id)
      // A message to a T3 session goes through T3, so this throws while nobody can tell whether it is one.
      const thread = session.t3 ?? t3Threads(t3Dir, [native]).get(native)
      return { ...session, ...(thread && { t3: thread }), path: cache.paths.get(id) }
    }
    const found = await locate(id, toolFiles, false)
    if (!found) return undefined
    const meta = (await resolveOldSummaries([found])).get(id)
    const thread = t3Threads(t3Dir, [found.native]).get(found.native)
    return { id, tool: found.tool, title: null, folder: null, ...meta, lastActivity: found.file.mtime, ...(thread && { t3: thread }), path: found.path }
  }

  function resolveSource(tool, file) {
    const src = sources[tool]
    if (tool === "antigravity") return typeof src?.resume === "function" ? src : near(tool, file)
    if (typeof src?.lines === "function" && typeof src?.resume === "function") return src
    if (tool === "claude" || tool === "codex") return lineSource(tool)
    return near(tool, file)
  }

  async function locate(id, toolFiles, checkCurrent = true) {
    const { tool, native } = parseId(id)
    if (checkCurrent) await current()
    let file = recent.get(id)
    if (!file) {
      if (typeof sources[tool].locate === "function") {
        const hit = await sources[tool].locate(native, toolFiles)
        if (hit && sessionFile(hit)) file = hit
      } else {
        const files = await oncePerTool(toolFiles, tool, () => sources[tool].files())
        file = files.find(item => item.sessionId === native && sessionFile(item))
      }
    }
    return file && { source: resolveSource(tool, file), tool, native, path: file.path, file }
  }

  async function tail({ id, limit = RECENT } = {}, ctx) {
    const span = startSpan(recorder, { parent: ctx?.trace, hop: "handler", name: "session.file.read" })
    const found = await locate(id)
    const cap = Math.min(Math.max(1, limit), 500)
    const read = found && await readTail(found, cap, reads)
    span.end(read ? "ok" : "not_found")
    if (!read) throw new FleetlinkError("not_found", "There is no session with that id.")
    return { id, total: read.total, messages: read.messages }
  }

  /** Two reads of one transcript, one after the other, as one read. */
  const joined = (first, next) => ({
    position: next.position,
    restarted: first.restarted || next.restarted,
    messages: next.restarted ? next.messages : [...first.messages, ...next.messages],
  })

  /**
   * `following` is set when a sent message's turn opens the watcher. A turn needs only what the
   * transcript gains, so `w.recent` stays undefined until a snapshot asks for it.
   */
  function startWatcher(topic, following) {
    const w = { count: 0, stopped: false, recent: undefined, position: undefined, turns: new Set() }
    /** One read at a time, so each message is appended once. */
    const queue = (path, step) => {
      w.chain = w.chain.then(async () => {
        if (w.stopped) return
        await step()
        remember(path, w)
      }).catch(error => logger.warn({ link: { event: "session_read_failed", message: error.message } }))
      return w.chain
    }
    const take = (read, reset = read.restarted) => {
      w.position = read.position
      if (reset) {
        w.recent = read.messages.slice(-RECENT).map(shapeMessage)
        events.append(topic, { type: "reset", messages: w.recent })
        return w.recent
      }
      const shaped = read.messages.map(shapeMessage)
      for (const message of shaped) {
        const [trace] = [...w.turns].map(turn => turn.see(message)).filter(Boolean)
        events.append(topic, { type: "message", message }, trace && { trace })
      }
      w.recent &&= [...w.recent, ...shaped].slice(-RECENT)
      return shaped
    }
    /**
     * Reads the transcript from the top for a watcher that started at its end. The transcript can
     * grow during that read, so the watcher's own position and the whole read both catch up until
     * the whole read finds nothing new: then both stopped at the same line.
     */
    async function whole(tool, source, path) {
      if (w.recent) return
      let mine = { position: w.position, restarted: false, messages: [] }
      let all = await readRecent(tool, source, path, RECENT)
      for (;;) {
        mine = joined(mine, await source.resume(path, { position: mine.position }))
        const rest = await source.resume(path, { position: all.position })
        all = joined(all, rest)
        if (!rest.restarted && rest.messages.length === 0) break
      }
      take(mine)
      w.recent = all.messages.slice(-RECENT).map(shapeMessage)
    }
    w.ready = (async () => {
      const found = await locate(topic.slice("session:".length))
      if (!found || w.stopped) return false
      // A transcript watched before is read from where that watcher stopped. One rewritten since then reads from the top.
      const last = positions.get(found.path)
      const kept = last && (following || last.recent) ? last : undefined
      // A viewer can resume even at sequence zero, just after the first snapshot.
      const replay = events.head(topic) > 0 || last?.recent !== undefined
      // A turn's first watcher starts at the end, unless the file changed since `since`: those messages are the turn's to see.
      const quiet = async () => following.since === undefined || (await stat(found.path)).mtimeMs < following.since
      const end = !kept && !replay && following && await quiet()
      const read = kept
        ? await found.source.resume(found.path, { position: kept.position })
        : end
          ? await found.source.resume(found.path, { from: "end" })
          : await readRecent(found.tool, found.source, found.path, RECENT)
      if (w.stopped) return false
      // Resuming devices read the event log without asking for a snapshot.
      if (replay) {
        w.recent = kept?.recent
        w.fresh = take(read, !kept || read.restarted).slice(-RECENT)
      } else {
        w.fresh = read.messages.slice(-RECENT).map(shapeMessage)
        w.position = read.position
        w.recent = end || (kept && !read.restarted) ? undefined : w.fresh
      }
      remember(found.path, w)
      w.chain = Promise.resolve()
      let debounce
      w.pull = () => queue(found.path, async () => take(await found.source.resume(found.path, { position: w.position })))
      w.hydrate = () => queue(found.path, () => whole(found.tool, found.source, found.path))
      // Multiplex one folder watcher per directory: SQLite transcripts take new steps in `-wal` beside the database.
      const unwatch = dirWatcher.watch(found.path, () => {
        clearTimeout(debounce)
        debounce = setTimeout(w.pull, 50)
      })
      w.stop = () => { clearTimeout(debounce); unwatch() }
      return true
    })().catch(error => {
      logger.warn({ link: { event: "session_read_failed", message: error.message } })
      return false
    })
    return w
  }

  /** The first subscriber to the list starts the poll where the last check left off, at once if that is overdue. */
  function poll() {
    timer = setTimeout(() => {
      void refresh()
      timer = setInterval(() => void refresh(), pollMs)
      timer.unref()
    }, Math.max(0, endedAt + pollMs - Date.now()))
    timer.unref()
  }

  function retain(topic, following) {
    if (topic === "sessions" && listeners++ === 0) poll()
    if (!topic.startsWith("session:")) return
    const w = watchers.get(topic) ?? startWatcher(topic, following)
    watchers.set(topic, w)
    w.count += 1
  }

  function release(topic) {
    if (topic === "sessions" && --listeners === 0) clearTimeout(timer)
    const w = watchers.get(topic)
    if (!w || --w.count > 0) return
    watchers.delete(topic)
    w.stopped = true
    w.stop?.()
  }

  /**
   * Keeps the session's watcher running while a sent message's turn is followed. Each new message
   * goes through `turn.see`, which returns the trace to append it under, if the turn claims it.
   * `settle` reads what the file holds now before resolving.
   */
  async function follow(id, turn, { since } = {}) {
    const topic = `session:${id}`
    retain(topic, { since })
    const w = watchers.get(topic)
    const pending = !w.pull
    if (!(await w.ready)) {
      release(topic)
      throw new FleetlinkError("not_found", "There is no session with that id.")
    }
    w.turns.add(turn)
    if (pending && since !== undefined) {
      for (const message of w.fresh) {
        const at = typeof message.at === "number" ? message.at : Date.parse(message.at ?? "")
        if (!Number.isNaN(at) && at >= since) turn.see(message)
      }
    }
    return {
      settle: () => w.pull(),
      stop() {
        if (w.turns.delete(turn)) release(topic)
      },
    }
  }

  async function snapshot(topic, ctx) {
    if (topic === "sessions") return { data: await list({}, ctx) }
    const w = watchers.get(topic)
    if (!w) return undefined
    const span = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: "session.file.read", attributes: { watch: true } })
    const found = await w.ready
    if (found && !w.recent) await w.hydrate()
    span.end(w.recent ? "ok" : "not_found")
    if (!w.recent) return undefined
    return { data: { messages: w.recent }, seq: events.head(topic) }
  }

  return {
    list, tail, snapshot, retain, release, entry, follow, watching: () => watchers.size,
    close() {
      clearTimeout(timer)
      for (const w of watchers.values()) {
        w.stopped = true
        w.stop?.()
      }
      watchers.clear()
    },
  }
}

/** The handler table. Each method names the scope it needs. */
export function sessionMethods(sessions, sender) {
  return {
    "sessions.list": { scope: "read", run: (params, ctx) => sessions.list(params ?? {}, ctx) },
    "sessions.tail": { scope: "read", run: (params, ctx) => sessions.tail(params ?? {}, ctx) },
    "session.send": { scope: "send", run: (params, ctx) => sender.send(sessions, params ?? {}, ctx) },
  }
}

/** Topics and the scope a subscriber needs. */
export const topicScope = topic => (topic === "sessions" || topic.startsWith("session:") ? "read" : undefined)

/** An event log whose subscribe also counts subscribers per topic, so a watcher runs only while someone listens. */
export function countedLog(events, sessions) {
  return Object.assign(Object.create(events), {
    subscribe(topic, listener) {
      sessions.retain(topic)
      const detach = events.subscribe(topic, listener)
      return () => {
        detach()
        sessions.release(topic)
      }
    },
  })
}
