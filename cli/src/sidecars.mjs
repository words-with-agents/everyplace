import { randomUUID } from "node:crypto"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { linkOnPath, SKILL_LIMITS as LIMITS } from "skillrc/io"
import { agentSkillDirs, hash, lexists, SKILL_NAME, writeFile } from "./files.mjs"

const INDEX = ".loadout-sidecars.json"

/**
 * Copies the skill folders in `from`, a folder the user trusts such as a skillrc store, into `dir`
 * on this computer. Links inside them are left out, never followed. A skill an agent folder under
 * `home` already holds, other than through Loadout's own link, is refused: Loadout never takes one over.
 */
export function importSidecars({ from, dir, home, store, refresh = false }) {
  const root = realpathSync(from)
  if (!lstatSync(root).isDirectory()) throw new Error(`${from} is not a folder.`)
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("The sidecar folder must not be a link.")
  const report = { imported: [], refused: [], links: [] }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const name = entry.name
    if (name.startsWith(".")) continue
    const refuse = (reason) => report.refused.push({ name, reason })
    if (!entry.isDirectory()) refuse("is not a folder; links are not followed")
    else if (!SKILL_NAME.test(name)) refuse("its name is not a safe skill name")
    else if (lexists(join(dir, name)) && !refresh) {
      if (!lexists(join(dir, name, INDEX))) refuse("incomplete import, use --refresh-sidecars to keep a backup and retry")
      continue
    }
    else if (!lstatSync(join(root, name, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) refuse("has no SKILL.md file")
    else {
      const taken = agentSkillDirs(home).map((agents) => join(agents, name)).find((link) =>
        lexists(link) && !(lstatSync(link).isSymbolicLink() && readlinkSync(link) === join(store, "skills", name)))
      if (taken) refuse(`${taken} exists and is not Loadout's`)
      else {
        try {
          copySkill(join(root, name), dir, name, report.links)
          report.imported.push(name)
        } catch (error) {
          refuse(error.message)
        }
      }
    }
  }
  return report
}

/** Copies one folder into `dir/name` through a staging folder, so a failure leaves nothing behind. */
function copySkill(source, dir, name, links) {
  const files = Object.create(null)
  const stage = join(dir, `.import-${randomUUID()}`)
  let count = 0
  let bytes = 0
  const walk = (rel) => {
    if (rel.split("/").length > LIMITS.depth) throw new Error(`nests folders more than ${LIMITS.depth} deep`)
    mkdirSync(join(stage, rel), { recursive: true, mode: 0o700 })
    for (const entry of readdirSync(join(source, rel), { withFileTypes: true })) {
      const file = rel ? `${rel}/${entry.name}` : entry.name
      if (file === INDEX) throw new Error("contains a reserved file name")
      if (entry.isSymbolicLink()) links.push(`${name}/${file}`)
      else if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) {
        const stat = lstatSync(join(source, file))
        if (++count > LIMITS.files || (bytes += stat.size) > LIMITS.bytes) throw new Error("is too large to keep")
        copyFileSync(join(source, file), join(stage, file))
        // Execute bits and read bits travel; setuid, sticky and group or world write do not.
        const mode = (stat.mode & 0o755) | 0o600
        chmodSync(join(stage, file), mode)
        if (file !== "SKILL.md") files[file] = { hash: hash(readFileSync(join(stage, file))), mode }
      }
    }
  }
  try {
    walk("")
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
export function sidecarFiles(dir, name, body, required) {
  if (!dir || !lexists(join(dir, name))) {
    if (required) return { files: [], conflict: `${name} pending: import local files with --sidecars-from` }
    return { files: [] }
  }
  try {
    if (lstatSync(dir).isSymbolicLink() || linkOnPath(dir, `${name}/${INDEX}`)) throw new Error("unexpected link")
    const kept = JSON.parse(readFileSync(join(dir, name, INDEX), "utf8"))
    return matchingFiles(dir, name, body, kept)
  } catch {
    return { files: [], conflict: `${name} as they were: unreadable local files, reimport with --refresh-sidecars` }
  }
}

function matchingFiles(dir, name, body, kept) {
  if (hash(body) !== kept.skill) return { files: [], conflict: `${name} as they were: its published SKILL.md differs from the one imported` }
  const original = join(dir, name, "SKILL.md")
  if (linkOnPath(dir, name + "/SKILL.md") || !lstatSync(original, { throwIfNoEntry: false })?.isFile() || hash(readFileSync(original)) !== kept.skill)
    return { files: [], conflict: `${name} as they were: the kept copy of SKILL.md changed on this computer` }
  const files = []
  for (const [rel, { hash: expected, mode }] of Object.entries(kept.files)) {
    const path = join(dir, name, rel)
    // The index is ours, but a path in it still has to stay inside the skill's folder.
    const safe = rel.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes("\\")) && rel !== "SKILL.md"
    const data = safe && !linkOnPath(join(dir, name), rel) && lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : null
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
