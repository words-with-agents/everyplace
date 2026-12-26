import { randomUUID } from "node:crypto"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { linkOnPath, skillBudget } from "skillrc/io"
import { adoptableTarget, agentSkillDirs, hash, inspectPath, lexists, manifestFile, pairingKey, readLink, regularFile, safeLstat, SKILL_NAME, writeFile } from "./files.mjs"

const INDEX = ".everyplace-sidecars.json"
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
    } catch (error) {
      if (lexists(backup)) renameSync(backup, target)
      throw error
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/**
 * The extra files for a published skill, as store paths with their bytes and mode, when the
 * published SKILL.md matches the one imported. Otherwise a conflict, and no file.
 */
export function sidecarFiles(dir, name, body, requirement, dirCache) {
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
    if (!lstatSync(index, { throwIfNoEntry: false })?.isFile()) throw new Error("missing or invalid index")
    const kept = JSON.parse(readFileSync(index, "utf8"))
    return matchingFiles(dir, name, body, kept, requirement, dirs)
  } catch {
    return { files: [], watchPath: null, conflict: `${name} as they were: unreadable local files, reimport with --refresh-sidecars` }
  }
}

function matchingFiles(dir, name, body, kept, requirement, dirCache) {
  const paths = Object.keys(kept.files)
  if (requirement === undefined && !paths.length) return { files: [] }
  const bodyBytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const bodyHash = hash(bodyBytes)
  if (bodyHash !== kept.skill) return { files: [], conflict: `${name} as they were: its published SKILL.md differs from the one imported` }
  const skillDir = join(dir, name)
  const original = join(skillDir, "SKILL.md")
  const { linked: origLinked, stat: origStat } = inspectPath(dir, name + "/SKILL.md", dirCache)
  if (origLinked || !origStat?.isFile() || origStat.size !== bodyBytes.length || !readFileSync(original).equals(bodyBytes))
    return { files: [], conflict: `${name} as they were: the kept copy of SKILL.md changed on this computer` }
  if (requirement && (!paths.length || attachmentDigest(paths) !== requirement))
    return { files: [], conflict: `${name} pending: the imported folder does not match the required file list; check it and use --refresh-sidecars` }
  const tracked = new Set(paths)
  const files = []
  for (const [rel, { hash: expected, mode }] of Object.entries(kept.files)) {
    // Older imports may have copied dependencies before the directory was excluded.
    if (isTrackedDependency(rel, tracked))
      return { files: [], conflict: `${name} pending: re-export without installed dependencies and reimport with --refresh-sidecars` }
    // The index is ours, but a path in it still has to stay inside the skill's folder.
    if (!safeAttachment(rel)) return { files: [], watchPath: null, conflict: `${name} as they were: the kept copy of ${rel} changed on this computer` }
    const { linked, stat } = inspectPath(skillDir, rel, dirCache)
    const data = !linked && stat?.isFile() ? readFileSync(join(skillDir, rel)) : null
    if (!data || hash(data) !== expected) return { files: [], watchPath: linked ? null : join(skillDir, rel), conflict: `${name} as they were: the kept copy of ${rel} changed on this computer` }
    files.push([`skills/${name}/${rel}`, data, (mode & 0o755) | 0o600, expected])
  }
  return { files, bodyHash }
}

export function describeImport(report, dir) {
  const lines = report.imported.map((name) => `kept the files of ${name} in ${join(dir, name)}`)
  for (const { name, reason } of report.refused) lines.push(`did not import ${name}: ${reason}`)
  for (const link of report.links) lines.push(`left out ${link}: links inside a skill are not followed`)
  return lines
}

export function verifiedSkill(manifest, name, dir, store) {
  const prefix = "skills/" + name + "/"
  const skill = prefix + "SKILL.md"
  const path = store ? skill : name + "/SKILL.md"
  if (!regularFile(store ?? dir, path)) return null
  const body = readFileSync(join(store ?? dir, path))
  if (hash(body) !== manifest.files[skill]) return null
  const { conflict, files } = sidecarFiles(dir, name, body, manifest.sidecarRequirements[name])
  if (conflict || files.some(([path, _bytes, mode, digest]) => manifest.files[path] !== digest || manifest.modes[path] !== mode))
    return null
  return { body, files: files.map(([path, bytes, mode]) => [path.slice(prefix.length), bytes, mode]) }
}

// A recovery copy is local to this pairing. Its index is never taken from profile items.
export function localSkills({ store, data, sidecars }, config, mode, out, log) {
  const folder = join("private", "skill-recovery", pairingKey(config))
  const snapshot = join(data, folder)
  if (mode === "repair" && !lexists(snapshot)) return
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestFile(store), "utf8"))
    if (!manifest.files) return null
  } catch {
    return null
  }
  const applied = manifest.sidecarRequirements ?? {}
  const pending = new Set(manifest.pendingSidecars ?? [])
  const required = new Set([...Object.keys(applied), ...pending])
  const report = { required: required.size, protected: 0, issues: 0 }
  if (out) mkdirSync(out, { mode: 0o700 })
  for (const name of required) {
    try {
      const recovering = mode === "repair"
      if (!Object.hasOwn(applied, name)) {
        if (recovering) continue
        throw new Error()
      }
      const digest = applied[name]
      if (!SKILL_NAME.test(name) || !digest || linkOnPath(data, folder)) throw new Error()
      const protectedDir = join(snapshot, name)
      const backup = () => verifiedSkill(manifest, name, snapshot)
      const backedUp = lexists(protectedDir) && backup()
      if (recovering) {
        if (backedUp) restoreMissing(sidecars, name, backedUp.body, backedUp.files)
        continue
      }
      if (backedUp) report.protected++
      const live = verifiedSkill(manifest, name, sidecars, store)
      if (!live) throw new Error()
      const { body, files } = live
      if (out || (mode === "protect" && !backedUp)) {
        stageSkill(out ?? snapshot, name, stage => {
          writeFile(join(stage, "SKILL.md"), body)
          for (const [rel, bytes, mode] of files) writeFile(join(stage, rel), bytes, mode)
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
    writeFileSync(path, bytes, { flag: "wx", mode })
    chmodSync(path, mode)
  }
}
