import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync } from "node:fs"
import { dirname, join, posix, relative } from "node:path"
import { linkOnPath } from "skillrc/io"
import { AGENTS, writeGlobalInstructions } from "./agent-files.mjs"
import { adoptableTarget, regularFile, skillDestinations, hash, manifestFile, lexists, readLink, SKILL_NAME, writeFile } from "./files.mjs"
import { releaseFiles } from "./skill-files.mjs"
import { projectSkillDirs, remoteSlug } from "./projects.mjs"
import { attachmentDigest, isDependencyDirectory, isTrackedDependency, sidecarFiles } from "./sidecars.mjs"

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const readOrNull = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null)
const SIDECAR_SOURCE = "file:skillrc-local"

function installedAttachments(paths, previousRequirement, requirement) {
  const expected = previousRequirement || requirement
  if (!expected || attachmentDigest(paths) === expected) return paths
  if (previousRequirement) return
  const tracked = new Set(paths)
  const portable = paths.filter(rel => !isTrackedDependency(rel, tracked))
  if (portable.length > 0 && attachmentDigest(portable) === expected) return portable
}

export function sidecarRequirement(source) {
  if (source === SIDECAR_SOURCE) return ""
  if (source?.startsWith(`${SIDECAR_SOURCE}:`)) return source.slice(SIDECAR_SOURCE.length + 1)
}

function pruneSkillDirs(store, file) {
  for (let dir = dirname(file); dir.startsWith(join(store, "skills") + "/"); dir = dirname(dir)) {
    try { rmdirSync(dir) } catch { break }
  }
}

function refreshSkill({ store, prefix, desired, previous, previousModes, report }) {
  const relativeTree = prefix.slice(0, -1)
  const tree = join(store, relativeTree)
  const changes = new Map(desired)
  const removals = []
  const directories = []
  function inspect(rel, replacingDirectory = false) {
    const path = join(store, rel)
    const stat = lstatSync(path)
    const wanted = desired.get(rel)
    if (stat.isDirectory()) {
      if (isDependencyDirectory(path)) {
        // Never replace a local installation or write through one of its links.
        const manifest = `${posix.dirname(rel)}/package.json`
        if (replacingDirectory || !desired.has(manifest) || wanted || [...desired.keys()].some(file => file.startsWith(rel + "/"))) return path
        return
      }
      for (const entry of readdirSync(path)) {
        const conflict = inspect(`${rel}/${entry}`, replacingDirectory || !!wanted)
        if (conflict) return conflict
      }
      if (wanted || replacingDirectory) directories.push(path)
      return
    }
    if (!stat.isFile() || rel === relativeTree) return path
    const actual = hash(readFileSync(path))
    const mode = stat.mode & 0o7777
    if (wanted && actual === wanted[2] && mode === (wanted[1] ?? mode)) {
      changes.delete(rel)
    } else if (previous[rel] !== actual || (previousModes[rel] !== undefined && previousModes[rel] !== mode)) {
      return path
    } else if (!wanted) {
      removals.push(path)
    }
  }
  const parent = join(store, "skills")
  const conflict = lexists(parent) && !lstatSync(parent).isDirectory() ? parent
    : lexists(tree) ? inspect(relativeTree) : undefined
  if (conflict) return conflict
  for (const path of removals) {
    rmSync(path)
    report.removed.push(path)
  }
  for (const path of directories) rmdirSync(path)
  for (const [rel, [data, mode]] of changes) {
    const path = join(store, rel)
    writeFile(path, data, mode)
    report.written.push(path)
  }
  for (const path of removals) pruneSkillDirs(store, path)
}

/** The files and links a profile’s items become, relative to the store. Unsafe names are skipped. */
export function plan(items, enabled = () => true) {
  const files = new Map()
  const skills = []
  const published = new Map()
  const skipped = []
  const connections = []
  for (const item of items) {
    if (item.kind === "skill" && SKILL_NAME.test(item.name)) {
      files.set(`skills/${item.name}/SKILL.md`, item.body)
      if (item.files && enabled(item.name)) published.set(item.name, releaseFiles(item).map(([file, text]) => [`skills/${item.name}/${file}`, text, 0o600]))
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
  return { files, skills, skipped, published }
}

/**
 * Writes items into `store`, links skills into the agents' folders under `home` and puts the
 * instructions in each agent's global instruction file. It only replaces or removes a file it wrote
 * and nobody changed since; anything else is kept and reported. A link into one of the `adopt`
 * folders (another manager's) is replaced and recorded in `adoptedFile`. `env` holds the variables
 * that move agents' folders, such as `CLAUDE_CONFIG_DIR`; without it every agent is in its default folder.
 */
export function apply({ items, skillsOnly, store, home, env = {}, project, skillProjects = [], sidecars, adopt = [], adoptedFile }) {
  const manifestPath = manifestFile(store)
  const rawManifest = readOrNull(manifestPath)
  const manifest = JSON.parse(rawManifest ?? '{"files":{},"links":{}}')
  const disabled = new Map(items.filter(item => item.kind === "skill").map(item => [item.name, item.disabledAgents]))
  // The server only knows claude and codex; Antigravity follows codex.
  const off = (name, agent) => disabled.get(name)?.includes(agent === "antigravity" ? "codex" : agent)
  const destinations = Object.entries(skillDestinations(home))
  const enabled = name => destinations.some(([agent]) => !off(name, agent))
  const { files, skills, skipped, published } = plan(items, enabled)
  const report = { written: [], removed: [], kept: [], local: [], linked: [], adopted: [], skipped, conflicts: [], held: [] }
  // A skill's files kept on this computer (see sidecars.mjs) join it only while its SKILL.md matches.
  const requirements = new Map(items.filter(item => item.kind === "skill").map(item => [item.name, sidecarRequirement(item.source)]))
  const managedSkills = new Set()
  const linkable = new Set()
  const keepLinks = new Set()
  const nextFiles = {}
  const nextModes = {}
  const nextRequirements = {}
  const pendingSidecars = []
  const oldModes = manifest.modes ?? {}
  const oldRequirements = manifest.sidecarRequirements ?? {}
  const oldSkillFiles = new Map()
  for (const rel of Object.keys(manifest.files)) {
    if (!rel.startsWith("skills/")) continue
    const slash = rel.indexOf("/", 7)
    if (slash === -1) continue
    const skill = rel.slice(7, slash)
    let list = oldSkillFiles.get(skill)
    if (!list) {
      list = []
      oldSkillFiles.set(skill, list)
    }
    list.push(rel)
  }
  const preserveSkill = (name, previous) => {
    for (const rel of previous) {
      nextFiles[rel] = manifest.files[rel]
      if (oldModes[rel] !== undefined) nextModes[rel] = oldModes[rel]
    }
    if (oldRequirements[name]) nextRequirements[name] = oldRequirements[name]
  }
  for (const name of skills) {
    const prefix = `skills/${name}/`
    const skillPath = `${prefix}SKILL.md`
    const previous = oldSkillFiles.get(name) ?? []
    if (!enabled(name)) {
      managedSkills.add(name)
      files.delete(skillPath)
      preserveSkill(name, previous)
      continue
    }
    const body = files.get(skillPath)
    const requirement = requirements.get(name)
    const attachments = previous.filter(rel => rel !== skillPath)
    const { files: extra, conflict: importConflict, bodyHash } = published.has(name)
      ? { files: published.get(name) }
      : sidecarFiles(sidecars, name, body, requirement)
    if (!published.has(name) && !importConflict && !extra.length && !requirement && !attachments.length) {
      linkable.add(name)
      continue
    }
    managedSkills.add(name)
    files.delete(skillPath)
    const desired = new Map([
      [skillPath, [body, undefined, bodyHash ?? hash(body)]],
      ...extra.map(([rel, data, mode, digest]) => [rel, [data, mode, digest ?? hash(data)]]),
    ])
    const blocked = !importConflict && refreshSkill({ store, prefix, desired, previous: manifest.files, previousModes: oldModes, report })
    const conflict = importConflict || (blocked && `${name} as they were: the installed skill has local changes`)
    if (conflict) {
      if (requirement !== undefined) pendingSidecars.push(name)
      report.conflicts.push(conflict)
      if (blocked) report.kept.push(blocked)
      preserveSkill(name, previous)
      // Older manifests tracked installed files without recording sidecar requirements.
      const requiredFiles = installedAttachments(attachments.map(rel => rel.slice(prefix.length)), oldRequirements[name], requirement)
      const installed = requiredFiles?.length && previous.includes(skillPath) && regularFile(store, skillPath)
        && requiredFiles.every(rel => regularFile(store, prefix + rel))
      if (requirement === undefined || installed) keepLinks.add(name)
    } else {
      linkable.add(name)
      if (requirement) nextRequirements[name] = requirement
      for (const [rel, [, mode, digest]] of desired) {
        nextFiles[rel] = digest
        if (mode !== undefined) nextModes[rel] = mode
      }
    }
  }
  // A skill limited to projects links only into those folders this computer has open, never into the user's own.
  const limits = new Map(items.filter(item => item.kind === "skill" && item.projects?.length).map(item => [item.name, item.projects]))
  const localProjects = skillProjects.map(dir => [dir, remoteSlug(dir)])
  const reaches = (name, link, target) => linkable.has(name) || (keepLinks.has(name) && manifest.links[link] === target && lexists(link))
  const links = [
    ...destinations.flatMap(([agent, dir]) =>
      skills.flatMap(name => {
        const link = join(dir, name)
        const target = join(store, "skills", name)
        return limits.has(name) || off(name, agent) || !reaches(name, link, target) ? [] : [[link, target]]
      }),
    ),
    ...localProjects.flatMap(([dir, slug]) =>
      Object.entries(projectSkillDirs).flatMap(([agent, folder]) =>
        skills.flatMap(name => {
          const link = join(dir, folder, name)
          const target = join(store, "skills", name)
          return limits.get(name)?.includes(slug) && !off(name, agent) && reaches(name, link, target) ? [[link, target, true]] : []
        }),
      ),
    ),
  ]
  const instructions = items.filter(item => item.kind === "instruction" && !item.optIn && files.has(`instructions/${item.name}`)).map(item => item.body)
  // Each agent's global file gets the instructions turned on for it on this computer.
  const texts = Object.fromEntries(Object.keys(AGENTS).map(agent => [agent, items
    .filter(item => item.kind === "instruction" && files.has(`instructions/${item.name}`) && !item.disabledAgents?.includes(agent))
    .map(item => item.body).join("\n\n")]))
  const nextGlobal = writeGlobalInstructions({ texts, home, env, previous: manifest.global, report })
  if (project) {
    // Only the local watcher chooses a project. No path or command comes from the website.
    const servers = agent => items.filter(item => item.kind === "connection" && !item.disabledAgents?.includes(agent)).map(({ id, body }) => ({
      // Clients merge project settings with the user's own servers by key.
      name: `everyplace_${id}`, url: new URL(body.trim()).href,
    }))
    const add = (name, body) => {
      files.set(`project/${name}`, body)
      links.push([join(project, name), join(store, "project", name), true])
    }
    if (instructions.length) {
      const text = instructions.join("\n\n")
      add("AGENTS.md", text)
      add("CLAUDE.md", text)
    }
    const claude = servers("claude")
    if (claude.length) {
      const mcpServers = Object.fromEntries(claude.map(({ name, url }) => [name, { type: "http", url }]))
      add(".mcp.json", JSON.stringify({ mcpServers }, null, 2) + "\n")
    }
    const codex = servers("codex")
    if (codex.length) {
      const toml = codex.map(({ name, url }) =>
        `[mcp_servers.${JSON.stringify(name)}]\nurl = ${JSON.stringify(url)}\n`,
      )
      const folder = join(project, ".codex")
      if (lexists(folder) && !lstatSync(folder).isDirectory()) report.local.push(folder)
      else add(".codex/config.toml", toml.join("\n"))
    }
  }
  for (const [rel, text] of files) {
    const path = join(store, rel)
    const ours = manifest.files[rel]
    // A link in the way, put there on this computer, is never written through.
    if (linkOnPath(store, rel)) {
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
      continue
    }
    const onDisk = existsSync(path) ? readFileSync(path) : null
    const desiredHash = hash(text)
    const diskHash = onDisk !== null ? hash(onDisk) : null
    if (diskHash !== null && diskHash === desiredHash) {
      nextFiles[rel] = desiredHash
    } else if (diskHash !== null && (!ours || diskHash !== ours)) {
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
    } else {
      writeFile(path, text)
      nextFiles[rel] = desiredHash
      report.written.push(path)
    }
  }
  for (const [rel, ours] of Object.entries(manifest.files)) {
    if (files.has(rel)) continue
    if (rel.startsWith("skills/") && managedSkills.has(rel.split("/")[1])) continue
    const path = join(store, rel)
    if (!regularFile(store, rel)) {
      if (lexists(path)) report.kept.push(path)
      continue
    }
    const onDisk = readFileSync(path)
    if (hash(onDisk) !== ours || (oldModes[rel] !== undefined && (lstatSync(path).mode & 0o7777) !== oldModes[rel])) {
      report.kept.push(path)
      continue
    }
    rmSync(path)
    report.removed.push(path)
    // Empty folders a skill's files left, up to its own folder.
    if (rel.startsWith("skills/")) pruneSkillDirs(store, path)
  }

  const nextLinks = {}
  let adopted
  for (const [link, target, projectLink] of links) {
    if (!lexists(target)) continue
    if (lexists(link)) {
      const current = readLink(link)
      const old = !projectLink && adoptedFile ? adoptableTarget(link, current, target, manifest.links[link], adopt) : undefined
      if (old !== undefined) {
        adopted ??= JSON.parse(readOrNull(adoptedFile) ?? "{}")
        if (typeof adopted !== "object" || Array.isArray(adopted) || !adopted) throw new Error("Invalid adopted links record.")
        adopted[link] = old
        writeFile(adoptedFile, JSON.stringify(adopted, null, 2) + "\n")
        const staged = join(dirname(link), `.everyplace-${randomUUID()}`)
        symlinkSync(target, staged, "dir")
        try { renameSync(staged, link) } finally { rmSync(staged, { force: true }) }
        nextLinks[link] = target
        report.adopted.push([link, old])
      } else if (current === target) nextLinks[link] = target
      else if (projectLink && !manifest.links[link]) report.local.push(link)
      else report.kept.push(link)
      continue
    }
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(target, link, lstatSync(target).isDirectory() ? "dir" : "file")
    nextLinks[link] = target
    report.linked.push(link)
  }
  removeLinks(manifest.links, nextLinks, report.removed)
  const nextManifest = JSON.stringify({ skillsOnly, files: nextFiles, links: nextLinks, modes: nextModes, sidecarRequirements: nextRequirements, pendingSidecars, global: nextGlobal }, null, 2) + "\n"
  if (nextManifest !== rawManifest) writeFile(manifestPath, nextManifest)
  return report
}

/** Only the number of mismatches leaves this computer. An unreadable manifest isn't a clean check. */
export function checkInstallation(store) {
  try {
    const manifest = JSON.parse(readFileSync(manifestFile(store), "utf8"))
    let changed = 0
    for (const [rel, expected] of Object.entries(manifest.files)) {
      const file = join(store, rel)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (stat?.isFile() && stat.size > 16 * 1024 * 1024) return null
      const mode = manifest.modes?.[rel]
      if (!stat?.isFile() || (mode !== undefined && (stat.mode & 0o7777) !== mode) || hash(readFileSync(file)) !== expected) changed++
    }
    for (const [link, target] of Object.entries(manifest.links)) {
      if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== target) changed++
    }
    return changed
  } catch {
    return null
  }
}

/** Puts back the links `apply` replaced, wherever nothing has taken their place. */
export function restoreAdopted(adoptedFile, log) {
  const record = readOrNull(adoptedFile)
  if (!record) return
  for (const [link, old] of Object.entries(JSON.parse(record))) {
    if (lexists(link)) continue
    try {
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(old, link, "dir")
    } catch (error) {
      if (error.code === "ENOTDIR" || error.code === "EEXIST") continue
      throw error
    }
    log(`restored ${link} (was ${old})`)
  }
  rmSync(adoptedFile)
}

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
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(".")) continue
        const path = join(dir, name)
        const entry = lstatSync(path, { throwIfNoEntry: false })
        if (!entry?.isDirectory() && !entry?.isSymbolicLink()) continue
        // Local status also reports replaced links. Only installed skills enter the shared inventory.
        if ((installedOnly || !ours[path]) && !statSync(join(path, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) continue
        if (entry.isSymbolicLink() && ours[path] && readlinkSync(path) === ours[path]) mine++
        else elsewhere++
      }
    } catch {
      return []
    }
    return [{ agent, dir: display, mine, elsewhere }]
  })
}

/** Removes the links and the global instruction blocks Everyplace made, where nobody changed them. */
export function detach(store, home, env = {}) {
  const manifest = readOrNull(manifestFile(store))
  if (!manifest) return
  const { links, global } = JSON.parse(manifest)
  removeLinks(links, {}, [])
  writeGlobalInstructions({ texts: {}, home, env, previous: global, report: { written: [], removed: [], held: [] } })
}

function removeLinks(links, nextLinks, removed) {
  for (const [link, target] of Object.entries(links)) {
    if (nextLinks[link]) continue
    if (readLink(link) === target) {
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
  for (const [path, old] of report.adopted) lines.push(`adopted ${show(path)} (was ${old})`)
  for (const path of report.removed) lines.push(`removed ${show(path)}`)
  for (const path of report.local) lines.push(`using existing project settings at ${show(path)}`)
  for (const path of report.kept) lines.push(`kept ${show(path)}: it was changed on this computer or is not Everyplace's`)
  for (const name of report.skipped) lines.push(`skipped ${name}: its name is not a safe file name`)
  for (const conflict of report.conflicts) lines.push(`left the local files of ${conflict}`)
  for (const { path, note } of report.held) lines.push(`left ${show(path)} alone: ${note}`)
  return lines
}
