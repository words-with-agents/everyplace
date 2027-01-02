import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { readCachedManifest, readLink, skillDestinations } from "./files.mjs"

function createStoreLookup(store) {
  const storeSkillsDir = join(store, "skills")
  const storeSkillsPrefix = storeSkillsDir + sep
  let storeSkillsReal = null
  let storeRealDirs = null
  try {
    storeSkillsReal = realpathSync(storeSkillsDir)
    storeRealDirs = new Set()
    for (const entry of readdirSync(storeSkillsReal, { withFileTypes: true })) {
      if (entry.isDirectory()) storeRealDirs.add(entry.name)
    }
  } catch {}
  const mdCache = new Map()

  const storeSkillName = (target) => {
    if (!storeRealDirs || !target.startsWith(storeSkillsPrefix)) return null
    const name = target.slice(storeSkillsPrefix.length)
    if (!name || name.includes(sep) || !storeRealDirs.has(name)) return null
    return name
  }

  const skillMdInfo = (name) => {
    let info = mdCache.get(name)
    if (info !== undefined) return info
    const dirReal = join(storeSkillsReal, name)
    const file = join(dirReal, "SKILL.md")
    const st = lstatSync(file, { throwIfNoEntry: false })
    if (st?.isFile()) {
      info = { isFile: true, key: file, resolved: dirReal }
    } else if (st?.isSymbolicLink()) {
      try {
        info = statSync(file, { throwIfNoEntry: false })?.isFile()
          ? { isFile: true, key: realpathSync(file), resolved: dirReal }
          : { isFile: false, key: null, resolved: dirReal }
      } catch {
        info = { isFile: false, key: null, resolved: dirReal }
      }
    } else {
      info = { isFile: false, key: null, resolved: dirReal }
    }
    mdCache.set(name, info)
    return info
  }

  return { storeSkillName, skillMdInfo }
}

function codexInventory(roots, ours, storeLookup) {
  const pending = roots.map(path => ({ path, depth: 0, isSymlink: undefined }))
  const visited = new Set()
  const skills = new Map()
  for (let index = 0; index < pending.length && index < 2000; index++) {
    const { path, depth, isSymlink } = pending[index]
    try {
      const expected = ours[path]
      let target
      let managed = false
      if (expected) {
        if (isSymlink === true) target = readlinkSync(path)
        else if (isSymlink === undefined) target = readLink(path)
        managed = target === expected
      }
      const storeName = managed ? storeLookup.storeSkillName(target) : null
      let resolved
      if (storeName !== null) {
        const info = storeLookup.skillMdInfo(storeName)
        if (info.isFile) {
          skills.set(info.key, true)
          visited.add(info.resolved)
          continue
        }
        resolved = info.resolved
      } else {
        resolved = realpathSync(path)
      }
      const seen = visited.has(resolved)
      if (seen && !managed) continue
      if (storeName === null) {
        try {
          const file = join(resolved, "SKILL.md")
          if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
            const key = realpathSync(file)
            skills.set(key, managed || skills.get(key) === true)
            visited.add(resolved)
            continue
          }
        } catch {}
      }
      if (seen) continue
      const entries = readdirSync(resolved, { withFileTypes: true })
      visited.add(resolved)
      if (depth >= 6) continue
      for (const entry of entries) {
        if (!entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
          pending.push({ path: join(path, entry.name), depth: depth + 1, isSymlink: entry.isSymbolicLink() })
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
    ours = readCachedManifest(store)?.parsed?.links ?? {}
  } catch {
    return []
  }
  const storeLookup = installedOnly ? createStoreLookup(store) : null
  const folders = skillDestinations(home)
  if (claudeHome) folders.claude = join(claudeHome, "skills")
  return Object.entries(folders).flatMap(([agent, dir]) => {
    const display = "~/" + relative(home, dir)
    if (agent === "codex" && installedOnly) {
      const counts = codexInventory([dir, ...codexSkillDirs], ours, storeLookup)
      return counts ? [{ agent, dir: display, ...counts }] : []
    }
    let mine = 0
    let elsewhere = 0
    let skipped = 0
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (!installedOnly && (error.code === "EACCES" || error.code === "EPERM")) return [{ agent, dir: display, unreadable: true }]
      return []
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue
      const path = join(dir, entry.name)
      try {
        const expected = ours[path]
        if (entry.isSymbolicLink() && expected) {
          const target = readlinkSync(path)
          if (target === expected) {
            if (installedOnly) {
              const storeName = storeLookup.storeSkillName(target)
              const hasSkillMd = storeName !== null
                ? storeLookup.skillMdInfo(storeName).isFile
                : Boolean(statSync(join(path, "SKILL.md"), { throwIfNoEntry: false })?.isFile())
              if (!hasSkillMd) continue
            }
            mine++
            continue
          }
        }
        // Local status also reports replaced links. Only installed skills enter the shared inventory.
        if ((installedOnly || !expected) && !statSync(join(path, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) continue
        elsewhere++
      } catch (error) {
        // A looping or disappearing link says nothing about the other skills.
        if (["ELOOP", "ENOENT", "ENOTDIR"].includes(error.code)) continue
        // The shared inventory has no place to say that a skill is missing from its count.
        if (installedOnly || (error.code !== "EACCES" && error.code !== "EPERM")) return []
        skipped++
      }
    }
    return [{ agent, dir: display, mine, elsewhere, ...(skipped && { skipped }) }]
  })
}
