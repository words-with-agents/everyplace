import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { manifestFile, readLink, skillDestinations } from "./files.mjs"

const readOrNull = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null)

function codexInventory(roots, ours) {
  const pending = roots.map(path => ({ path, depth: 0 }))
  const visited = new Set()
  const skills = new Map()
  for (let index = 0; index < pending.length && index < 2000; index++) {
    const { path, depth } = pending[index]
    try {
      const resolved = realpathSync(path)
      const managed = Boolean(ours[path] && readLink(path) === ours[path])
      const seen = visited.has(resolved)
      if (seen && !managed) continue
      try {
        const file = join(resolved, "SKILL.md")
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
          const key = realpathSync(file)
          skills.set(key, managed || skills.get(key) === true)
          visited.add(resolved)
          continue
        }
      } catch {}
      if (seen) continue
      const entries = readdirSync(resolved, { withFileTypes: true })
      visited.add(resolved)
      if (depth >= 6) continue
      for (const entry of entries) {
        if (!entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
          pending.push({ path: join(path, entry.name), depth: depth + 1 })
      }
    } catch {}
  }
  if (visited.size === 0) return null
  let mine = 0
  for (const managed of skills.values()) if (managed) mine++
  return { mine, elsewhere: skills.size - mine }
}

/** How many skills each agent folder holds, split by whether Everyplace links them. */
export function skillCounts(store, home, { installedOnly = false, claudeHome, codexSkillDirs = [] } = {}) {
  let ours
  try {
    ours = JSON.parse(readOrNull(manifestFile(store)) ?? "null")?.links ?? {}
  } catch {
    return []
  }
  const folders = skillDestinations(home)
  if (claudeHome) folders.claude = join(claudeHome, "skills")
  return Object.entries(folders).flatMap(([agent, dir]) => {
    const display = "~/" + relative(home, dir)
    if (agent === "codex" && installedOnly) {
      const counts = codexInventory([dir, ...codexSkillDirs], ours)
      return counts ? [{ agent, dir: display, ...counts }] : []
    }
    let mine = 0
    let elsewhere = 0
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue
      const path = join(dir, entry.name)
      try {
        // Local status also reports replaced links. Only installed skills enter the shared inventory.
        if ((installedOnly || !ours[path]) && !statSync(join(path, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) continue
        if (entry.isSymbolicLink() && ours[path] && readlinkSync(path) === ours[path]) mine++
        else elsewhere++
      } catch (error) {
        // A looping or disappearing link says nothing about the other skills.
        if (error.code !== "ELOOP" && error.code !== "ENOENT" && error.code !== "ENOTDIR") return []
      }
    }
    return [{ agent, dir: display, mine, elsewhere }]
  })
}
