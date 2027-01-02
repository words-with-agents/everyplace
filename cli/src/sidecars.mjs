import { randomUUID } from "node:crypto"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { linkOnPath, skillBudget } from "skillrc/io"
import { adoptableTarget, agentSkillDirs, createFile, fileStamp, hash, inspectPath, lexists, manifestFile, pairingKey, readCachedManifest, readLink, rememberVerifiedFile, safeLstat, SKILL_NAME, stampOf, verifiedFileMatch, writeFile } from "./files.mjs"

const INDEX = ".everyplace-sidecars.json"
const MAX_INDEX_CACHE = 4096
const MAX_INTACT_CACHE = 4096
const sidecarIndexCache = new Map()
const intactSidecarCache = new Map()

export class SidecarChangedError extends Error {}
export const isSidecarIndex = (rel) => rel === INDEX
export const safeAttachment = (rel) => rel !== "SKILL.md" && !isSidecarIndex(rel) && rel.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\"))
export const attachmentDigest = (paths) => hash(JSON.stringify([...paths].sort()))

function indexFile(dir, name) {
  if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, name)).isDirectory()) return
  const path = join(dir, name, INDEX)
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) return path
}

export function isDependencyDirectory(path) {
  return basename(path) === "node_modules" && lstatSync(join(dirname(path), "package.json"), { throwIfNoEntry: false })?.isFile()
}

export function isTrackedDependency(rel, paths) {
  return rel.split("/").slice(0, -1).some((part, index, folders) =>
    part === "node_modules" && paths.has([...folders.slice(0, index), "package.json"].join("/")),
  )
}

export function inspectSidecars(source, visit) {
  const budget = skillBudget()
  const walk = (rel) => {
    if (rel) budget.depth(rel)
    for (const entry of readdirSync(join(source, rel), { withFileTypes: true })) {
      const file = rel ? `${rel}/${entry.name}` : entry.name
      const path = join(source, file)
      const stat = lstatSync(path)
      if (stat.isDirectory() && (entry.name === "__pycache__" || isDependencyDirectory(path))) continue
      if (stat.isFile()) budget.file(stat.size)
      visit(file, stat)
      if (stat.isDirectory()) walk(file)
    }
  }
  walk("")
}

export const isAttachment = (rel, stat) => safeAttachment(rel) && stat.isFile()

/**
 * Copies the skill folders in `from`, a folder the user trusts such as a skillrc store, into `dir`
 * on this computer. Links inside them are left out, never followed. A skill an agent folder under
 * `home` already holds is refused unless Everyplace owns the link or the user opted into its adoption.
 */
export function importSidecars({ from, dir, home, store, refresh = false, adopt = [] }) {
  const root = realpathSync(from)
  if (!lstatSync(root).isDirectory()) throw new Error(`${from} is not a folder.`)
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("The sidecar folder must not be a link.")
  const manifest = adopt.length ? manifestFile(store) : undefined
  const recorded = manifest && lexists(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).links : {}
  const report = { imported: [], refused: [], links: [] }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const name = entry.name
    if (name.startsWith(".")) continue
    const refuse = (reason) => report.refused.push({ name, reason })
    try {
      if (!entry.isDirectory()) refuse("is not a folder; links are not followed")
      else if (!SKILL_NAME.test(name)) refuse("its name is not a safe skill name")
      else if (!refresh && lexists(join(dir, name))) {
        if (!indexFile(dir, name)) refuse("incomplete import, use --refresh-sidecars to keep a backup and retry")
      }
      else if (!lstatSync(join(root, name, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) refuse("has no SKILL.md file")
      else {
        const target = join(store, "skills", name)
        const taken = agentSkillDirs(home).map((agents) => join(agents, name)).find((link) => {
          if (!lexists(link)) return false
          const old = readLink(link)
          return old !== target && adoptableTarget(link, old, target, recorded[link], adopt) === undefined
        })
        if (taken) refuse(`${taken} exists and is not Everyplace's`)
        else {
          copySkill(join(root, name), dir, name, report.links)
          report.imported.push(name)
        }
      }
    } catch (error) {
      refuse(error.message)
    }
  }
  return report
}

/** Moves a kept copy aside once the profile has replaced the skill it came with. Import it again to use it. */
export function retireSidecar(dir, name) {
  renameSync(join(dir, name), join(dir, `.backup-${name}-${randomUUID()}`))
}

/** Copies one folder into `dir/name` through a staging folder, so a failure leaves nothing behind. */
function copySkill(source, dir, name, links) {
  stageSkill(dir, name, stage => {
    const files = Object.create(null)
    inspectSidecars(source, (file, stat) => {
      if (isSidecarIndex(file)) throw new Error("contains a reserved file name")
      if (stat.isSymbolicLink()) links.push(`${name}/${file}`)
      else if (stat.isDirectory()) mkdirSync(join(stage, file), { mode: 0o700 })
      else if ((file === "SKILL.md" && stat.isFile()) || isAttachment(file, stat)) {
        copyFileSync(join(source, file), join(stage, file))
        // Execute bits and read bits travel; setuid, sticky and group or world write do not.
        const mode = (stat.mode & 0o755) | 0o600
        chmodSync(join(stage, file), mode)
        if (file !== "SKILL.md") files[file] = { hash: hash(readFileSync(join(stage, file))), mode }
      }
    })
    const skill = hash(readFileSync(join(stage, "SKILL.md")))
    writeFile(join(stage, INDEX), JSON.stringify({ skill, files }))
  })
}

function stageSkill(dir, name, fill) {
  const stage = join(dir, `.import-${randomUUID()}`)
  try {
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    fill(stage)
    const target = join(dir, name)
    const backup = join(dir, `.backup-${name}-${randomUUID()}`)
    if (lexists(target)) renameSync(target, backup)
    try {
      renameSync(stage, target)
      intactSidecarCache.clear()
    } catch (error) {
      if (lexists(backup)) renameSync(backup, target)
      throw error
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function readIndex(index) {
  const stat = lstatSync(index, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error("missing or invalid index")
  const { stamp, settled } = stampOf(stat)
  const hit = sidecarIndexCache.get(index)
  if (hit && hit.stamp === stamp) return hit.value
  const kept = JSON.parse(readFileSync(index, "utf8"))
  const entries = Object.entries(kept.files)
  const paths = entries.map(([rel]) => rel)
  const tracked = new Set(paths)
  const value = {
    skill: kept.skill,
    entries,
    paths,
    digest: paths.length ? attachmentDigest(paths) : "",
    hasTrackedDep: paths.some(rel => isTrackedDependency(rel, tracked)),
    unsafeRel: paths.find(rel => !safeAttachment(rel)),
  }
  if (settled) {
    if (sidecarIndexCache.size >= MAX_INDEX_CACHE) sidecarIndexCache.clear()
    sidecarIndexCache.set(index, { stamp, value })
  } else {
    sidecarIndexCache.delete(index)
  }
  return value
}

/**
 * The extra files for a published skill, as store paths with their bytes and mode, when the
 * published SKILL.md matches the one imported. Otherwise a conflict, and no file.
 */
export function sidecarFiles(dir, name, body, requirement, dirCache, options = {}) {
  if (requirement === "") return { files: [], conflict: `${name} pending: re-export this skill with --with-sidecars to record the required files` }
  if (!dir) {
    if (requirement) return { files: [], conflict: `${name} pending: import local files with --sidecars-from` }
    return { files: [] }
  }
  const skillDir = join(dir, name)
  const skillStat = safeLstat(skillDir)
  if (!skillStat) {
    if (requirement) return { files: [], conflict: `${name} pending: import local files with --sidecars-from` }
    return { files: [] }
  }
  const dirs = dirCache ?? new Set()
  try {
    if (!dirs.has(dir)) {
      if (!lstatSync(dir).isDirectory()) throw new Error("missing or invalid index")
      dirs.add(dir)
    }
    if (!skillStat.isDirectory()) throw new Error("missing or invalid index")
    dirs.add(skillDir)
    const index = join(skillDir, INDEX)
    const kept = readIndex(index)
    const match = matchingFiles(dir, name, body, kept, requirement, dirs, options)
    if (!match.conflict || requirement !== undefined || kept.paths.length) return match
    // With no other file to keep, a changed SKILL.md is only an update.
    return { files: [], ...(kept.skill !== (options.original ?? options.bodyHash) && { replaced: kept.skill }) }
  } catch {
    return { files: [], watchPath: null, conflict: `${name} as they were: unreadable local files, reimport with --refresh-sidecars` }
  }
}

function matchingFiles(dir, name, body, kept, requirement, dirCache, { lazy = false, bodyHash: knownBodyHash, original: sent, needBytes = true } = {}) {
  const { paths, entries, digest, hasTrackedDep, unsafeRel } = kept
  // The server sent this text without some fields. The copy imported here may still hold them.
  const own = Boolean(sent) && sent === kept.skill
  let text
  if (own) {
    body = undefined
    knownBodyHash = sent
  }
  const hasBody = body !== undefined
  const bodyLen = hasBody ? (Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body)) : undefined
  const bodyHash = knownBodyHash ?? hash(body)
  if (bodyHash !== kept.skill) return { files: [], conflict: `${name} as they were: its published SKILL.md differs from the one imported` }
  const skillDir = join(dir, name)
  const original = join(skillDir, "SKILL.md")
  const { linked: origLinked, stat: origStat } = inspectPath(dir, name + "/SKILL.md", dirCache, true)
  if (origLinked || !origStat?.isFile() || (bodyLen !== undefined && Number(origStat.size) !== bodyLen))
    return { files: [], conflict: `${name} as they were: the kept copy of SKILL.md changed on this computer` }
  const { stamp: origStamp, settled: origSettled } = stampOf(origStat)
  if (own || !verifiedFileMatch(original, origStamp, bodyHash)) {
    const onDisk = readFileSync(original)
    const matches = hasBody
      ? onDisk.equals(Buffer.isBuffer(body) ? body : Buffer.from(body))
      : hash(onDisk) === bodyHash
    if (!matches)
      return { files: [], conflict: `${name} as they were: the kept copy of SKILL.md changed on this computer` }
    if (own) text = onDisk.toString()
    rememberVerifiedFile(original, origStamp, origSettled, bodyHash)
  }
  if (requirement && (!paths.length || digest !== requirement))
    return { files: [], conflict: `${name} pending: the imported folder does not match the required file list; check it and use --refresh-sidecars` }
  if (hasTrackedDep)
    return { files: [], conflict: `${name} pending: re-export without installed dependencies and reimport with --refresh-sidecars` }
  if (unsafeRel !== undefined)
    return { files: [], watchPath: null, conflict: `${name} as they were: the kept copy of ${unsafeRel} changed on this computer` }
  const files = []
  for (const [rel, { hash: expected, mode }] of entries) {
    const { linked, stat } = inspectPath(skillDir, rel, dirCache, true)
    if (linked || !stat?.isFile()) return { files: [], watchPath: linked ? null : join(skillDir, rel), conflict: `${name} as they were: the kept copy of ${rel} changed on this computer` }
    const filePath = join(skillDir, rel)
    const { stamp, settled } = stampOf(stat)
    const normalizedMode = (mode & 0o755) | 0o600
    if (verifiedFileMatch(filePath, stamp, expected)) {
      const size = Number(stat.size)
      if (!needBytes) {
        files.push([`skills/${name}/${rel}`, null, normalizedMode, expected, size])
      } else if (lazy) {
        const conflictMessage = `${name} as they were: the kept copy of ${rel} changed on this computer`
        const load = () => {
          let data
          try {
            data = readFileSync(filePath)
          } catch {
            throw new SidecarChangedError(conflictMessage)
          }
          if (hash(data) !== expected) throw new SidecarChangedError(conflictMessage)
          return data
        }
        files.push([`skills/${name}/${rel}`, load, normalizedMode, expected, size])
      } else {
        files.push([`skills/${name}/${rel}`, readFileSync(filePath), normalizedMode, expected, size])
      }
      continue
    }
    const data = readFileSync(filePath)
    if (hash(data) !== expected) return { files: [], watchPath: filePath, conflict: `${name} as they were: the kept copy of ${rel} changed on this computer` }
    rememberVerifiedFile(filePath, stamp, settled, expected)
    files.push([`skills/${name}/${rel}`, needBytes ? data : null, normalizedMode, expected, data.length])
  }
  return { files, text }
}

export function describeImport(report, dir) {
  const lines = report.imported.map((name) => `kept the files of ${name} in ${join(dir, name)}`)
  for (const { name, reason } of report.refused) lines.push(`did not import ${name}: ${reason}`)
  for (const link of report.links) lines.push(`left out ${link}: links inside a skill are not followed`)
  return lines
}

export function verifiedSkill(manifest, name, dir, store, { needBytes = true } = {}) {
  const prefix = "skills/" + name + "/"
  const skill = prefix + "SKILL.md"
  const expectedSkill = manifest.files[skill]
  if (!expectedSkill) return null
  const root = store ?? dir
  const path = store ? skill : name + "/SKILL.md"
  const { linked, stat } = inspectPath(root, path, undefined, true)
  if (linked || !stat?.isFile()) return null
  const fullPath = join(root, path)
  const { stamp, settled } = stampOf(stat)
  let body
  if (needBytes || !verifiedFileMatch(fullPath, stamp, expectedSkill)) {
    body = readFileSync(fullPath)
    if (hash(body) !== expectedSkill) return null
    rememberVerifiedFile(fullPath, stamp, settled, expectedSkill)
  }
  const { conflict, files } = sidecarFiles(dir, name, body, manifest.sidecarRequirements[name], undefined, { bodyHash: expectedSkill, needBytes })
  if (conflict || files.some(([filePath, _bytes, mode, digest]) => manifest.files[filePath] !== digest || manifest.modes[filePath] !== mode))
    return null
  return { body, files: files.map(([filePath, bytes, mode]) => [filePath.slice(prefix.length), bytes, mode]) }
}

function readManifest(store) {
  const cached = readCachedManifest(store)
  return cached?.parsed?.files ? cached.parsed : null
}

function sidecarIntact(sidecarsDir, name, expectedRels, sidecarDirs, rootStamp) {
  if (!rootStamp) return false
  const skillDir = join(sidecarsDir, name)
  const cacheKey = `${skillDir}\0${expectedRels.join("\0")}`
  const hit = intactSidecarCache.get(cacheKey)
  if (hit && hit.rootStamp === rootStamp.stamp) {
    let allDirsMatch = true
    for (const [dir, stamp] of hit.dirStamps) {
      if (fileStamp(dir).stamp !== stamp) {
        allDirsMatch = false
        break
      }
    }
    if (allDirsMatch) return true
  }
  const touchedDirs = new Set([skillDir])
  for (const rel of expectedRels) {
    const { linked, stat } = inspectPath(sidecarsDir, `${name}/${rel}`, sidecarDirs)
    if (linked || !stat?.isFile()) {
      intactSidecarCache.delete(cacheKey)
      return false
    }
    const dir = dirname(join(sidecarsDir, name, rel))
    if (dir !== sidecarsDir) touchedDirs.add(dir)
  }
  const { linked: idxLinked, stat: idxStat } = inspectPath(sidecarsDir, `${name}/${INDEX}`, sidecarDirs)
  if (idxLinked || !idxStat?.isFile()) {
    intactSidecarCache.delete(cacheKey)
    return false
  }
  if (rootStamp.settled) {
    const dirStamps = []
    let allSettled = true
    for (const dir of touchedDirs) {
      const st = fileStamp(dir)
      if (st.stamp === "missing" || !st.settled) {
        allSettled = false
        break
      }
      dirStamps.push([dir, st.stamp])
    }
    if (allSettled) {
      if (intactSidecarCache.size >= MAX_INTACT_CACHE) intactSidecarCache.clear()
      intactSidecarCache.set(cacheKey, { rootStamp: rootStamp.stamp, dirStamps })
    } else {
      intactSidecarCache.delete(cacheKey)
    }
  }
  return true
}

// A recovery copy is local to this pairing. Its index is never taken from profile items.
export function localSkills({ store, data, sidecars }, config, mode, out, log) {
  const folder = join("private", "skill-recovery", pairingKey(config))
  const snapshot = join(data, folder)
  if (mode === "repair" && !lexists(snapshot)) return
  let manifest
  try {
    manifest = readManifest(store)
    if (!manifest) return null
  } catch {
    return null
  }
  const applied = manifest.sidecarRequirements ?? {}
  const pending = new Set(manifest.pendingSidecars ?? [])
  const required = new Set([...Object.keys(applied), ...pending])
  const report = { required: required.size, protected: 0, issues: 0 }
  if (out) mkdirSync(out, { mode: 0o700 })
  const recovering = mode === "repair"
  const snapshotLinked = required.size > 0 && linkOnPath(data, folder)
  let manifestSkillFiles
  let sidecarsRoot = null
  const sidecarDirs = new Set()
  if (recovering && required.size > 0) {
    manifestSkillFiles = new Map()
    for (const rel of Object.keys(manifest.files)) {
      if (!rel.startsWith("skills/")) continue
      const slash = rel.indexOf("/", 7)
      if (slash === -1) continue
      const skill = rel.slice(7, slash)
      let list = manifestSkillFiles.get(skill)
      if (!list) {
        list = []
        manifestSkillFiles.set(skill, list)
      }
      list.push(rel.slice(slash + 1))
    }
    const sidecarsStat = lstatSync(sidecars, { bigint: true, throwIfNoEntry: false })
    if (sidecarsStat?.isDirectory()) {
      sidecarsRoot = stampOf(sidecarsStat)
      sidecarDirs.add(sidecars)
    }
  }
  for (const name of required) {
    try {
      if (!Object.hasOwn(applied, name)) {
        if (recovering) continue
        throw new Error()
      }
      const digest = applied[name]
      if (!SKILL_NAME.test(name) || !digest || snapshotLinked) throw new Error()
      if (recovering) {
        const expectedRels = manifestSkillFiles.get(name)
        if (expectedRels?.includes("SKILL.md") && sidecarIntact(sidecars, name, expectedRels, sidecarDirs, sidecarsRoot)) continue
      }
      const protectedDir = join(snapshot, name)
      const backup = () => verifiedSkill(manifest, name, snapshot, undefined, { needBytes: recovering })
      const backedUp = lexists(protectedDir) && backup()
      if (recovering) {
        if (backedUp) restoreMissing(sidecars, name, backedUp.body, backedUp.files)
        continue
      }
      if (backedUp) report.protected++
      const needLiveBytes = Boolean(out || (mode === "protect" && !backedUp))
      const live = verifiedSkill(manifest, name, sidecars, store, { needBytes: needLiveBytes })
      if (!live) throw new Error()
      const { body, files } = live
      if (needLiveBytes) {
        stageSkill(out ?? snapshot, name, stage => {
          writeFile(join(stage, "SKILL.md"), body)
          for (const [rel, bytes, fileMode] of files) writeFile(join(stage, rel), bytes, fileMode)
          if (!out) writeFile(join(stage, INDEX), indexText(body, files))
        })
      }
      if (!backedUp && lexists(protectedDir)) {
        if (!backup()) throw new Error()
        report.protected++
      }
      if (pending.has(name)) throw new Error()
    } catch {
      log?.("Could not verify local skill files for " + name)
      report.issues++
    }
  }
  return report
}

function indexText(body, entries) {
  const files = Object.fromEntries(entries.map(([rel, bytes, mode]) => [rel, { hash: hash(bytes), mode }]))
  return JSON.stringify({ skill: hash(body), files })
}

function restoreMissing(dir, name, body, files) {
  if (lexists(dir) && !lstatSync(dir).isDirectory()) throw new Error()
  const missing = []
  const add = (rel, bytes, mode) => {
    const path = join(dir, name, rel)
    if (linkOnPath(dir, name + "/" + rel)) throw new Error()
    if (!lexists(path)) missing.push({ path, bytes, mode })
    else if (!lstatSync(path).isFile() || !readFileSync(path).equals(bytes)) throw new Error()
  }
  add("SKILL.md", body, 0o600)
  for (const [rel, bytes, mode] of files) add(rel, bytes, mode)
  if (!lexists(join(dir, name, INDEX)))
    add(INDEX, Buffer.from(indexText(body, files)), 0o600)
  for (const { path, bytes, mode } of missing) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    createFile(path, bytes, mode)
  }
  if (missing.length) intactSidecarCache.clear()
}
