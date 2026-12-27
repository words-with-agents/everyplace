import { randomUUID } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { performance } from "node:perf_hooks"

const RACY_MS = 20
const MAX_LAUNCHER_CACHE = 64
let cachedLauncherBytes
const launcherCache = new Map()

const fileStamp = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`
const isSettled = stat => {
  const nowMs = performance.timeOrigin + performance.now()
  return nowMs - Number(stat.mtimeNs) / 1e6 > RACY_MS && nowMs - Number(stat.ctimeNs) / 1e6 > RACY_MS
}

function isPrivateDirectory(dir) {
  const info = lstatSync(dir, { throwIfNoEntry: false })
  return Boolean(info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077))
}

function privateDirectory(dir) {
  if (!isAbsolute(dir)) throw new Error("Use an absolute pool directory")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!isPrivateDirectory(dir)) throw new Error("Use a private, owner-only pool directory")
  return dir
}

function launcherBytes() {
  if (cachedLauncherBytes) return cachedLauncherBytes
  const local = readFileSync(new URL("./claude-launch.mjs", import.meta.url))
  // In a packed CLI, ./claude-launch.mjs is the full standalone launcher.
  // In a source checkout, it is a re-export stub, so read the source package file directly without evaluating it.
  cachedLauncherBytes = local.includes("runPoolClaude")
    ? local
    : readFileSync(new URL(import.meta.resolve("@everyplace/teleproxy/claude-launch.mjs")))
  return cachedLauncherBytes
}

// T3 runs a standalone copy. Keep it current even when the selection itself has not changed.
export function ensureClaudeLauncher(dir) {
  const root = privateDirectory(join(privateDirectory(dir), "claude"))
  const path = join(root, "auto.mjs")
  const expected = launcherBytes()
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (stat?.isFile() && (stat.mode & 0o777n) === 0o700n && stat.size === BigInt(expected.length)) {
    const stamp = fileStamp(stat)
    if (launcherCache.get(path) === stamp) return
    let matches = false
    try {
      matches = readFileSync(path).equals(expected)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
    if (matches) {
      const after = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (after && fileStamp(after) === stamp && isSettled(after)) {
        if (launcherCache.size >= MAX_LAUNCHER_CACHE) launcherCache.clear()
        launcherCache.set(path, stamp)
      } else {
        launcherCache.delete(path)
      }
      return
    }
  }
  launcherCache.delete(path)
  const tmp = path + "." + randomUUID()
  writeFileSync(tmp, expected, { flag: "wx", mode: 0o700 })
  try {
    chmodSync(tmp, 0o700)
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
