import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { inside } from "skillrc/io"

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
export { MAX_BODY } from "./skill-files.mjs"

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
  if (roots.some(root => relative(root, resolved) !== "" && inside(root, resolved))) return old
}

export function manifestFile(store) {
  const legacy = join(store, ".loadout-manifest.json")
  return existsSync(legacy) ? legacy : join(store, ".everyplace-manifest.json")
}

export const hash = (text) => createHash("sha256").update(text).digest("hex")
export const pairingKey = config => hash(JSON.stringify([config.server, config.workspaceId, config.machineId, config.token]))
export const lexists = (path) => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function regularFile(store, rel) {
  let path = store
  const parts = rel.split("/")
  const file = parts.pop()
  for (const part of parts) {
    path = join(path, part)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return false
  }
  return lstatSync(join(path, file), { throwIfNoEntry: false })?.isFile()
}

export function writeFile(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.everyplace-${randomUUID()}`)
  // Scripts from the server land as plain files: never executable, never run. Only a skill's own
  // files, imported from this computer, keep the execute bits they had here.
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
  if (mode !== 0o600) chmodSync(tmp, mode)
  renameSync(tmp, path)
}
