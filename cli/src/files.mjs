import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)
export { MAX_BODY } from "./skill-files.mjs"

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

export const hash = (text) => createHash("sha256").update(text).digest("hex")
export const pairingKey = config => hash(JSON.stringify([config.server, config.workspaceId, config.machineId, config.token]))
export const workflowFolder = (where, config) => join(where.data, "workflows", config ? pairingKey(config) : "local")
export const safeLstat = (path) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

export const lexists = (path) => safeLstat(path) !== undefined

const RACY_MS = 20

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

export function inspectPath(root, rel, dirCache) {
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
  const stat = lstatSync(join(at, leaf), { throwIfNoEntry: false })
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

export function writeFile(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.everyplace-${randomUUID()}`)
  const fd = openSync(tmp, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, text)
      // Scripts from the server stay non-executable. Local files can keep their execute bits.
      if (mode !== 0o600) fchmodSync(fd, mode)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
