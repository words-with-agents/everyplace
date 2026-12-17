import { createHash } from "node:crypto"
import { closeSync, openSync, readdirSync, readSync } from "node:fs"
import { join } from "node:path"

const CHUNK = 1 << 20
const MAX_LINE = 16 << 20
const HEAD = 1024
const EMPTY_HASH = createHash("sha256").digest("hex")

export function* walk(root, match, depth = 8, strict = false) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (strict) throw error
    return
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory() && depth > 0) yield* walk(path, match, depth - 1, strict)
    else if (entry.isFile() && match.test(entry.name)) yield path
  }
}

function hashBlock(fd, length, start = 0) {
  if (length <= 0) return EMPTY_HASH
  const buf = Buffer.allocUnsafe(length)
  const n = readSync(fd, buf, 0, length, start)
  return createHash("sha256").update(buf.subarray(0, n)).digest("hex")
}

// Rotation can keep the same inode and first line while replacing the rest of the file.
function beforeOffset(fd, offset) {
  const size = Math.min(HEAD, offset)
  return hashBlock(fd, size, offset - size)
}

export function readNew(path, stat, cursor, onLine, options = false) {
  const strict = typeof options === "boolean" ? options : Boolean(options?.strict)
  const returnCursor = typeof options === "object" && options !== null && "returnCursor" in options ? options.returnCursor : true
  const onReset = typeof options === "object" && options !== null ? options.onReset : undefined
  const sharedBuf = typeof options === "object" && options !== null ? options.buffer : undefined
  const ino = String(stat.ino)
  if (cursor && cursor.ino === ino && cursor.size === stat.size && cursor.mtime === stat.mtimeMs) return null
  const fd = openSync(path, "r")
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
    const remaining = stat.size - offset
    const chunkSize = Math.min(CHUNK, Math.max(1, remaining))
    const buf = remaining > 0
      ? (sharedBuf && sharedBuf.length >= chunkSize ? sharedBuf : Buffer.allocUnsafe(chunkSize))
      : null
    let carry = null
    let skipping = false
    let pos = offset
    let done = offset
    while (pos < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - pos), pos)
      if (n === 0) break
      const start0 = pos - (carry?.length ?? 0)
      const data = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n)
      pos += n
      let start = 0
      let end
      while ((end = data.indexOf(10, start)) !== -1) {
        if (!skipping && end - start <= MAX_LINE) onLine(data.toString("utf8", start, end), ctx)
        else if (strict) throw Object.assign(new Error("A transcript line was too large."), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
        skipping = false
        start = end + 1
        done = start0 + start
      }
      const rest = data.length - start
      // A line too long to hold is skipped whole; a partial last line waits for the next read.
      if (skipping || rest > MAX_LINE) {
        skipping = true
        carry = null
      } else carry = rest ? Buffer.from(data.subarray(start)) : null
    }
    if (!returnCursor) return { ino, size: stat.size, mtime: stat.mtimeMs, offset: done, ctx }
    return { ino, size: stat.size, mtime: stat.mtimeMs, offset: done, headLen, head: hashBlock(fd, headLen), tail: beforeOffset(fd, done), ctx }
  } finally {
    closeSync(fd)
  }
}
