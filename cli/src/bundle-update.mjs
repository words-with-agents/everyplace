import { isDeepStrictEqual as same } from "node:util"
import { nameKey, skillBudget } from "skillrc/io"
import { incoming, saved } from "./bundle-files.mjs"
import { hash } from "./files.mjs"

function mergeBundle(merged, manifestEntries, upstream) {
  const budget = skillBudget()
  const paths = [...merged.keys()].sort()
  const keys = new Map()
  const skills = new Set()
  const manifest = {}
  for (const path of paths) {
    const parts = path.split("/")
    const [name] = parts
    let prefix = ""
    for (const part of parts) {
      prefix = prefix ? prefix + "/" + part : part
      const key = nameKey(prefix)
      if ((keys.has(key) && keys.get(key) !== prefix) || (prefix !== path && merged.has(prefix)))
        throw new Error("Overlapping bundle paths.")
      keys.set(key, prefix)
    }
    const { bytes } = merged.get(path)
    budget.depth(path)
    budget.file(bytes.length)
    skills.add(name)
    manifest[path] = manifestEntries.get(path)
  }
  if (!skills.size) throw new Error("No skills found.")
  for (const name of skills) {
    if (!merged.has(name + "/SKILL.md")) throw new Error("Missing SKILL.md in " + name)
  }
  return { files: merged, manifest, skills, digest: hash(JSON.stringify(manifest)), upstream }
}

export function update(current, source, values, log) {
  const next = incoming(source)
  const merged = new Map(next.files)
  const manifestEntries = new Map(Object.entries(next.manifest))
  const keep = new Set(values.keep)
  const take = new Set(values.take)
  const conflicts = []
  const paths = new Set([...Object.keys(current.upstream), ...current.files.keys(), ...next.files.keys()])
  for (const path of paths) {
    const base = current.upstream[path]
    const local = current.manifest[path]
    const vendor = next.manifest[path]
    if (same(local, vendor)) continue
    const edited = !same(local, base)
    if (edited && take.delete(path)) continue
    if (keep.delete(path) || (edited && same(vendor, base))) {
      if (local) {
        merged.set(path, current.files.get(path))
        manifestEntries.set(path, local)
      } else {
        merged.delete(path)
        manifestEntries.delete(path)
      }
      log("keep local " + path)
    } else if (edited) {
      conflicts.push(path)
    }
  }
  if (conflicts.length) throw new Error("Conflict in " + conflicts.join(", ") + ". Choose --keep <path> or --take <path> for each one.")
  if (keep.size || take.size) throw new Error("Check the selected paths against the preview.")
  return mergeBundle(merged, manifestEntries, next.manifest)
}

export function rollback(dir, current) {
  if (!current.previous) throw new Error("No previous revision.")
  const prior = saved(dir, current.previous.id)
  if (prior.digest !== current.previous.digest) throw new Error("The previous revision changed.")
  return prior
}

export function changes(current, next, log) {
  for (const path of new Set([...current.files.keys(), ...next.files.keys()])) {
    if (same(current.manifest[path], next.manifest[path])) continue
    const action = !next.files.has(path) ? "remove" : current.files.has(path) ? "change" : "add"
    log(action + " " + path)
  }
}
