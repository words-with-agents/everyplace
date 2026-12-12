import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Where agents look for user skills. Loadout links its copy into each one that has no skill by that name. */
export const agentSkillDirs = (home) => [join(home, ".claude", "skills"), join(home, ".agents", "skills")]

const hash = (text) => createHash("sha256").update(text).digest("hex")
const readOrNull = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null)
const lexists = (path) => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.loadout-${randomUUID()}`)
  // Scripts land as plain files: never executable, never run.
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
  renameSync(tmp, path)
}

/** The files and links a workspace's items become, relative to the store. Unsafe names are skipped. */
export function plan(items) {
  const files = new Map()
  const skills = []
  const skipped = []
  const connections = []
  for (const item of items) {
    if (item.kind === "skill" && SKILL_NAME.test(item.name)) {
      files.set(`skills/${item.name}/SKILL.md`, item.body)
      skills.push(item.name)
    } else if ((item.kind === "script" || item.kind === "instruction") && FILE_NAME.test(item.name) && !item.name.includes("..")) {
      files.set(`${item.kind}s/${item.name}`, item.body)
    } else if (item.kind === "connection") {
      connections.push({ name: item.name, url: item.body.trim(), source: item.source })
    } else {
      skipped.push(item.name)
    }
  }
  files.set("connections.json", JSON.stringify(connections, null, 2) + "\n")
  return { files, skills, skipped }
}

/**
 * Writes items into `store` and links skills into the agents' folders under `home`. It only replaces
 * or removes a file it wrote and nobody changed since; anything else is kept and reported.
 */
export function apply({ items, store, home }) {
  const manifestPath = join(store, ".loadout-manifest.json")
  const manifest = JSON.parse(readOrNull(manifestPath) ?? '{"files":{},"links":{}}')
  const { files, skills, skipped } = plan(items)
  const report = { written: [], removed: [], kept: [], linked: [], skipped }
  const nextFiles = {}

  for (const [rel, text] of files) {
    const path = join(store, rel)
    const onDisk = readOrNull(path)
    const ours = manifest.files[rel]
    if (onDisk !== null && hash(onDisk) === hash(text)) {
      nextFiles[rel] = hash(text)
    } else if (onDisk !== null && (!ours || hash(onDisk) !== ours)) {
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
    } else {
      writeFile(path, text)
      nextFiles[rel] = hash(text)
      report.written.push(path)
    }
  }
  for (const [rel, ours] of Object.entries(manifest.files)) {
    if (files.has(rel)) continue
    const path = join(store, rel)
    const onDisk = readOrNull(path)
    if (onDisk === null) continue
    if (hash(onDisk) !== ours) {
      report.kept.push(path)
      continue
    }
    rmSync(path)
    report.removed.push(path)
    if (rel.startsWith("skills/")) {
      try {
        rmdirSync(dirname(path))
      } catch {}
    }
  }

  const nextLinks = {}
  for (const dir of agentSkillDirs(home)) {
    for (const name of skills) {
      const link = join(dir, name)
      const target = join(store, "skills", name)
      if (lexists(link)) {
        if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) nextLinks[link] = target
        else report.kept.push(link)
        continue
      }
      mkdirSync(dir, { recursive: true })
      symlinkSync(target, link, "dir")
      nextLinks[link] = target
      report.linked.push(link)
    }
  }
  removeLinks(manifest.links, nextLinks, report.removed)
  writeFile(manifestPath, JSON.stringify({ files: nextFiles, links: nextLinks }, null, 2) + "\n")
  return report
}

/** Only the number of mismatches leaves this computer. An unreadable manifest isn't a clean check. */
export function checkInstallation(store) {
  try {
    const manifest = JSON.parse(readFileSync(join(store, ".loadout-manifest.json"), "utf8"))
    let changed = 0
    for (const [rel, expected] of Object.entries(manifest.files)) {
      const file = join(store, rel)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (stat?.isFile() && stat.size > 16 * 1024 * 1024) return null
      if (!stat?.isFile() || hash(readFileSync(file)) !== expected) changed++
    }
    for (const [link, target] of Object.entries(manifest.links)) {
      if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== target) changed++
    }
    return changed
  } catch {
    return null
  }
}

export function detach(store) {
  const manifest = readOrNull(join(store, ".loadout-manifest.json"))
  if (manifest) removeLinks(JSON.parse(manifest).links, {}, [])
}

function removeLinks(links, nextLinks, removed) {
  for (const [link, target] of Object.entries(links)) {
    if (nextLinks[link]) continue
    if (lexists(link) && lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) {
      rmSync(link)
      removed.push(link)
    }
  }
}

export function describe(report, store, home) {
  const show = (path) => (path.startsWith(store) ? relative(store, path) : "~/" + relative(home, path))
  const lines = []
  for (const path of report.written) lines.push(`wrote ${show(path)}`)
  for (const path of report.linked) lines.push(`linked ${show(path)}`)
  for (const path of report.removed) lines.push(`removed ${show(path)}`)
  for (const path of report.kept) lines.push(`kept ${show(path)}: it was changed on this computer or is not Loadout's`)
  for (const name of report.skipped) lines.push(`skipped ${name}: its name is not a safe file name`)
  return lines
}
