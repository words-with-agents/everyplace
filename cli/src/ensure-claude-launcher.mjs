import { randomUUID } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"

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
  const local = readFileSync(new URL("./claude-launch.mjs", import.meta.url))
  // In a packed CLI, ./claude-launch.mjs is the full standalone launcher.
  // In a source checkout, it is a re-export stub, so read the source package file directly without evaluating it.
  if (local.includes("runPoolClaude")) return local
  return readFileSync(new URL(import.meta.resolve("@everyplace/teleproxy/claude-launch.mjs")))
}

// T3 runs a standalone copy. Keep it current even when the selection itself has not changed.
export function ensureClaudeLauncher(dir) {
  const root = privateDirectory(join(privateDirectory(dir), "claude"))
  const path = join(root, "auto.mjs")
  const expected = launcherBytes()
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isFile() && (stat.mode & 0o777) === 0o700 && readFileSync(path).equals(expected)) return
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
