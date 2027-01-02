import { createHash } from "node:crypto"
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { join } from "node:path"

const CHUNK = 1 << 20
export const MAX_LINE = 16 << 20
export const HEAD = 1024
const EMPTY_HASH = createHash("sha256").digest("hex")

export const isLocked = error => error?.code === "EACCES" || error?.code === "EPERM"

/** A directory can allow listing names but deny access to their metadata. */
export function scanStat(path, onLocked) {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if (!onLocked || !isLocked(error)) throw error
    onLocked(error)
  }
}

/** Matching files under `root`. With `strict`, a folder that cannot be read throws, except a locked one when `onLocked` counts it. */
export function* walk(root, match, depth = 8, strict = false, skipMissing = false, onLocked) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (onLocked && isLocked(error)) onLocked()
    else if (strict && !(skipMissing && error.code === "ENOENT")) throw error
    return
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory() && depth > 0) yield* walk(path, match, depth - 1, strict, skipMissing, onLocked)
    else if (entry.isFile() && match.test(entry.name)) yield path
  }
}

export function hashBlock(fd, length, start = 0) {
  if (length <= 0) return EMPTY_HASH
  const buf = Buffer.allocUnsafe(length)
  const n = readSync(fd, buf, 0, length, start)
  return createHash("sha256").update(buf.subarray(0, n)).digest("hex")
}

// Rotation can keep the same inode and first line while replacing the rest of the file.
export function beforeOffset(fd, offset) {
  const size = Math.min(HEAD, offset)
  return hashBlock(fd, size, offset - size)
}

export function verifyAnchor(fd, stat, cursor) {
  if (!cursor || typeof cursor !== "object") return false
  const offset = cursor.offset
  const headLen = cursor.headLen
  if (!Number.isSafeInteger(cursor.size) || cursor.size < offset || stat.size <= cursor.size) return false
  if (cursor.ino !== String(stat.ino)) return false
  if (!Number.isSafeInteger(offset) || offset <= 0 || stat.size < offset) return false
  if (!Number.isSafeInteger(headLen) || headLen <= 0 || headLen > HEAD || headLen > offset) return false
  return hashBlock(fd, headLen, 0) === cursor.head && beforeOffset(fd, offset) === cursor.tail
}

export function makeAnchor(fd, stat, offset) {
  const headLen = Math.min(HEAD, offset)
  return {
    ino: String(stat.ino),
    size: stat.size,
    offset,
    headLen,
    head: hashBlock(fd, headLen, 0),
    tail: beforeOffset(fd, offset),
  }
}

export function readFd(fd, stat, offset, ctx, onLine, { strict = false, buffer: sharedBuf, raw = false } = {}) {
  const remaining = stat.size - offset
  const chunkSize = Math.min(CHUNK, Math.max(1, remaining))
  const buf = remaining > 0
    ? (sharedBuf && sharedBuf.length >= chunkSize ? sharedBuf : Buffer.allocUnsafe(chunkSize))
    : null
  const parts = []
  let carried = 0
  let pos = offset
  let done = offset
  while (pos < stat.size) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - pos), pos)
    if (n === 0) break
    const data = buf.subarray(0, n)
    let start = 0
    let end
    while ((end = data.indexOf(10, start)) !== -1) {
      const lineStart = done
      const lineEnd = pos + end + 1
      if (carried + end - start > MAX_LINE) {
        if (strict) throw Object.assign(new Error("A transcript line was too large."), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
      } else if (carried) {
        parts.push(data.subarray(start, end))
        const joined = Buffer.concat(parts)
        if (raw) onLine(joined, 0, joined.length, ctx, lineStart, lineEnd)
        else onLine(joined.toString("utf8"), ctx, lineStart, lineEnd)
      } else if (raw) {
        onLine(data, start, end, ctx, lineStart, lineEnd)
      } else {
        onLine(data.toString("utf8", start, end), ctx, lineStart, lineEnd)
      }
      if (carried) {
        parts.length = 0
        carried = 0
      }
      start = end + 1
      done = lineEnd
    }
    pos += n
    // The next read overwrites the buffer. Keep only the unfinished line, up to the limit.
    if (start < n && pos < stat.size) {
      carried += n - start
      if (carried > MAX_LINE) parts.length = 0
      else parts.push(Buffer.from(data.subarray(start)))
    }
  }
  return done
}

export function readNew(path, stat, cursor, onLine, options = false) {
  const strict = typeof options === "boolean" ? options : Boolean(options?.strict)
  const returnCursor = typeof options === "object" && options !== null && "returnCursor" in options ? options.returnCursor : true
  const onReset = typeof options === "object" && options !== null ? options.onReset : undefined
  const sharedBuf = typeof options === "object" && options !== null ? options.buffer : undefined
  const raw = typeof options === "object" && options !== null ? Boolean(options.raw) : false
  const ino = String(stat.ino)
  if (cursor && cursor.ino === ino && cursor.size === stat.size && cursor.mtime === stat.mtimeMs) return null
  let fd
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (options?.skipMissing && error.code === "ENOENT") return null
    throw error
  }
  try {
    const headLen = Math.min(HEAD, stat.size)
    let offset = cursor?.offset ?? 0
    let ctx = cursor?.ctx ?? {}
    const same = cursor && cursor.ino === ino && stat.size >= offset
      && hashBlock(fd, cursor.headLen) === cursor.head && beforeOffset(fd, offset) === cursor.tail
    if (!same) {
      if (cursor) onReset?.()
      offset = 0
      ctx = {}
    }
    const done = readFd(fd, stat, offset, ctx, onLine, { strict, buffer: sharedBuf, raw })
    if (!returnCursor) return { ino, size: stat.size, mtime: stat.mtimeMs, offset: done, ctx }
    return { ino, size: stat.size, mtime: stat.mtimeMs, offset: done, headLen, head: hashBlock(fd, headLen), tail: beforeOffset(fd, done), ctx }
  } finally {
    closeSync(fd)
  }
}
