import { randomUUID } from "node:crypto"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { linkOnPath, skillBudget } from "skillrc/io"
import { adoptableTarget, agentSkillDirs, hash, lexists, manifestFile, readLink, SKILL_NAME, writeFile } from "./files.mjs"

const INDEX = ".everyplace-sidecars.json"
const LEGACY_INDEX = ".loadout-sidecars.json"
export const isSidecarIndex = (rel) => rel === INDEX || rel === LEGACY_INDEX
const safeAttachment = (rel) => rel !== "SKILL.md" && !isSidecarIndex(rel) && rel.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\"))
export const attachmentDigest = (paths) => hash(JSON.stringify([...paths].sort()))

function indexFile(dir, name) {
  if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, name)).isDirectory()) return
  for (const file of [INDEX, LEGACY_INDEX]) {
    const path = join(dir, name, file)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat) return stat.isFile() ? path : undefined
  }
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
  const files = Object.create(null)
  const stage = join(dir, `.import-${randomUUID()}`)
  try {
    mkdirSync(stage, { recursive: true, mode: 0o700 })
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
export function sidecarFiles(dir, name, body, requirement) {
  if (requirement === "") return { files: [], conflict: `${name} pending: re-export this skill with --with-sidecars to record the required files` }
  if (!dir || !lexists(join(dir, name))) {
    if (requirement) return { files: [], conflict: `${name} pending: import local files with --sidecars-from` }
    return { files: [] }
  }
  try {
    const index = indexFile(dir, name)
    if (!index) throw new Error("missing or invalid index")
    const kept = JSON.parse(readFileSync(index, "utf8"))
    return matchingFiles(dir, name, body, kept, requirement)
  } catch {
    return { files: [], conflict: `${name} as they were: unreadable local files, reimport with --refresh-sidecars` }
  }
}

function matchingFiles(dir, name, body, kept, requirement) {
  const paths = Object.keys(kept.files)
  if (requirement === undefined && !paths.length) return { files: [] }
  if (hash(body) !== kept.skill) return { files: [], conflict: `${name} as they were: its published SKILL.md differs from the one imported` }
  const original = join(dir, name, "SKILL.md")
  if (linkOnPath(dir, name + "/SKILL.md") || !lstatSync(original, { throwIfNoEntry: false })?.isFile() || hash(readFileSync(original)) !== kept.skill)
    return { files: [], conflict: `${name} as they were: the kept copy of SKILL.md changed on this computer` }
  if (requirement && (!paths.length || attachmentDigest(paths) !== requirement))
    return { files: [], conflict: `${name} pending: the imported folder does not match the required file list; check it and use --refresh-sidecars` }
  const tracked = new Set(paths)
  const files = []
  for (const [rel, { hash: expected, mode }] of Object.entries(kept.files)) {
    // Older imports may have copied dependencies before the directory was excluded.
    if (isTrackedDependency(rel, tracked))
      return { files: [], conflict: `${name} pending: re-export without installed dependencies and reimport with --refresh-sidecars` }
    const path = join(dir, name, rel)
    // The index is ours, but a path in it still has to stay inside the skill's folder.
    const data = safeAttachment(rel) && !linkOnPath(join(dir, name), rel) && lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : null
    if (!data || hash(data) !== expected) return { files: [], conflict: `${name} as they were: the kept copy of ${rel} changed on this computer` }
    files.push([`skills/${name}/${rel}`, data, (mode & 0o755) | 0o600])
  }
  return { files }
}

export function describeImport(report, dir) {
  const lines = report.imported.map((name) => `kept the files of ${name} in ${join(dir, name)}`)
  for (const { name, reason } of report.refused) lines.push(`did not import ${name}: ${reason}`)
  for (const link of report.links) lines.push(`left out ${link}: links inside a skill are not followed`)
  return lines
}
