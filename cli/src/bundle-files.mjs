import { lstatSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { standardPlaces } from "fleethosts"
import { nameKey, readTarFiles, segmentProblem, skillBudget } from "skillrc/io"
import { hash, lexists, readLink, regularFile, SKILL_NAME } from "./files.mjs"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"
import { inspectSidecars } from "./sidecars.mjs"
import { validatePrivateSkill } from "./skill-folder.mjs"

function folderFiles(source) {
  const root = resolve(source)
  if (!lstatSync(root).isDirectory()) throw new Error("Choose a real directory.")
  const prefix = lexists(join(root, "SKILL.md")) ? basename(root) + "/" : ""
  const files = new Map()
  inspectSidecars(root, (path, stat) => {
    if (stat.isDirectory()) return
    if (!stat.isFile()) throw new Error("Only regular files can enter a bundle.")
    files.set(prefix + path, { bytes: readFileSync(join(root, path)), execute: stat.mode & 0o111 })
  })
  return files
}

export function inspect(files) {
  const budget = skillBudget()
  const paths = [...files.keys()].sort()
  const keys = new Map()
  const skills = new Set()
  const manifest = {}
  for (const path of paths) {
    const parts = path.split("/")
    const [name] = parts
    if (!SKILL_NAME.test(name) || parts.length < 2 || parts.some(p => segmentProblem(p) || SENSITIVE_FILE.test(p) || p === "node_modules"))
      throw new Error("Unsafe path or private file in the bundle.")
    let prefix = ""
    for (const part of parts) {
      prefix = prefix ? prefix + "/" + part : part
      const key = nameKey(prefix)
      if ((keys.has(key) && keys.get(key) !== prefix) || (prefix !== path && files.has(prefix)))
        throw new Error("Overlapping bundle paths.")
      keys.set(key, prefix)
    }
    const { bytes, execute } = files.get(path)
    budget.depth(path)
    budget.file(bytes.length)
    if (containsSecret(path) || containsSecret(bytes.toString("utf8"))) throw new Error("Remove private credentials before importing.")
    skills.add(name)
    manifest[path] = [hash(bytes), execute]
  }
  if (!skills.size) throw new Error("No skills found.")
  for (const name of skills) {
    const body = files.get(name + "/SKILL.md")
    if (!body) throw new Error("Missing SKILL.md in " + name)
    validatePrivateSkill(name, new TextDecoder("utf-8", { fatal: true }).decode(body.bytes))
  }
  return { files, manifest, skills, digest: hash(JSON.stringify(manifest)) }
}

export function incoming(source) {
  const stat = lstatSync(source)
  if (stat.isDirectory()) return inspect(folderFiles(source))
  if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error("Choose a folder or a tar file up to 100 MiB.")
  const files = readTarFiles(standardPlaces("everyplace"), readFileSync(source))
  for (const path of files.keys()) {
    if (path.split("/").slice(0, -1).includes("__pycache__")) files.delete(path)
  }
  return inspect(files)
}

export function saved(dir, id = readLink(join(dir, "current")), { allowDamaged = false } = {}) {
  if (!/^revision-[a-zA-Z0-9]+$/.test(id) || !regularFile(dir, id + "/baseline.json")) throw new Error("No saved bundle.")
  const root = join(dir, id)
  const read = name => JSON.parse(readFileSync(join(root, name), "utf8"))
  const baseline = read("baseline.json")
  const history = regularFile(root, "history.json") && read("history.json")
  const metadata = { id, baseline, upstream: history ? history.upstream : baseline, previous: history?.previous }
  const baselineSkills = allowDamaged
    ? [...new Set(Object.keys(baseline).map(path => path.split("/")[0]).filter(name => SKILL_NAME.test(name)))]
    : []
  try {
    const live = inspect(folderFiles(join(root, "files")))
    if (baselineSkills.some(name => !live.skills.has(name))) {
      return { ...live, ...metadata, damaged: true, skills: new Set([...live.skills, ...baselineSkills]) }
    }
    return { ...live, ...metadata }
  } catch (error) {
    if (!allowDamaged) throw error
    return { ...metadata, damaged: true, skills: new Set(baselineSkills) }
  }
}
