import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync } from "node:fs"
import { basename, dirname, join, posix, relative, sep } from "node:path"
import { linkOnPath, samePath } from "skillrc/io"
import { AGENTS, locations, writeGlobalInstructions } from "./agent-files.mjs"
import { adoptableTarget, regularFile, skillDestinations, hash, inspectPath, manifestFile, lexists, readLink, safeLstat, SKILL_NAME, writeFile } from "./files.mjs"
import { releaseFiles } from "./skill-files.mjs"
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

function pruneSkillDirs(store, file, dirCache) {
  for (let dir = dirname(file); dir.startsWith(join(store, "skills") + "/"); dir = dirname(dir)) {
    try {
      rmdirSync(dir)
      dirCache?.delete(dir)
    } catch { break }
  }
}

function refreshSkill({ store, prefix, desired, previous, previousModes, report, dirCache }) {
  const relativeTree = prefix.slice(0, -1)
  const tree = join(store, relativeTree)
  const changes = new Map(desired)
  const removals = []
  const directories = []
  function inspect(rel, replacingDirectory = false, knownStat) {
    const path = join(store, rel)
    const stat = knownStat ?? lstatSync(path)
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
    const mode = stat.mode & 0o7777
    const prevModeMismatch = previousModes[rel] !== undefined && previousModes[rel] !== mode
    if (wanted) {
      const expectedBytes = Buffer.isBuffer(wanted[0]) ? wanted[0] : Buffer.from(wanted[0])
      const modeMatches = mode === (wanted[1] ?? mode)
      if (modeMatches && stat.size === expectedBytes.length) {
        const onDisk = readFileSync(path)
        if (onDisk.equals(expectedBytes)) {
          changes.delete(rel)
          return
        }
        if (prevModeMismatch || previous[rel] !== hash(onDisk)) return path
        return
      }
      if (prevModeMismatch || previous[rel] === undefined || (stat.size !== expectedBytes.length && previous[rel] === wanted[2])) return path
      if (previous[rel] !== hash(readFileSync(path))) return path
      return
    }
    if (prevModeMismatch || previous[rel] === undefined || previous[rel] !== hash(readFileSync(path))) return path
    removals.push(path)
  }
  const parent = join(store, "skills")
  let parentConflict
  if (!dirCache?.has(parent)) {
    const parentStat = safeLstat(parent)
    if (parentStat) {
      if (parentStat.isDirectory()) dirCache?.add(parent)
      else parentConflict = parent
    }
  }
  const treeStat = parentConflict ? undefined : safeLstat(tree)
  const conflict = parentConflict ?? (treeStat ? inspect(relativeTree, false, treeStat) : undefined)
  if (conflict) return conflict
  for (const path of removals) {
    rmSync(path)
    report.removed.push(path)
  }
  for (const path of directories) {
    rmdirSync(path)
    dirCache?.delete(path)
  }
  for (const [rel, [data, mode]] of changes) {
    const path = join(store, rel)
    writeFile(path, data, mode)
    report.written.push(path)
  }
  for (const path of removals) pruneSkillDirs(store, path, dirCache)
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
export function apply({ items, skillsOnly, store, home, env = {}, project, skillScope, sidecars, adopt = [], adoptedFile }) {
  const manifestPath = manifestFile(store)
  const rawManifest = readOrNull(manifestPath)
  const manifest = JSON.parse(rawManifest ?? '{"files":{},"links":{}}')
  const byName = new Map(items.filter(item => item.kind === "skill").map(item => [item.name, item]))
  // The server only knows claude and codex; Antigravity follows codex.
  const off = (name, agent) => byName.get(name)?.disabledAgents?.includes(agent === "antigravity" ? "codex" : agent)
  const destinations = Object.entries(skillDestinations(home))
  const enabled = name => destinations.some(([agent]) => !off(name, agent))
  const { files, skills, skipped, published } = plan(items, enabled)
  // Follow the item across a rename without making the new name global.
  const localSkills = new Map(Object.entries(manifest.localSkills ?? {}))
  for (const { id, name } of byName.values()) {
    if (localSkills.has(id)) localSkills.set(id, name)
  }
  const projectFolders = localSkills.size || skillScope
    ? ["claude", "codex"].map(agent => [agent, locations(agent, home).project.skills[0]])
    : []
  const projectLinks = []
  if (skillScope) {
    const { name, directory } = skillScope
    if (!skills.includes(name) || !enabled(name)) throw new Error("Choose a skill enabled on this computer.")
    if (directory) {
      if (samePath(directory, home)) throw new Error("Run --local-skill from a project folder. Your home folder holds global skills.")
      const target = join(store, "skills", name)
      for (const [agent, folder] of projectFolders) {
        if (off(name, agent)) continue
        const link = join(directory, folder, name)
        if (linkOnPath(directory, folder) || (lexists(link) && readLink(link) !== target))
          throw new Error(`Cannot link the skill without replacing local files or following a link: ${link}`)
        projectLinks.push([link, target, true])
      }
      localSkills.set(byName.get(name).id, name)
    } else localSkills.delete(byName.get(name).id)
  }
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
  const storeDirs = new Set()
  const sidecarDirs = new Set()
  let sidecarEntries
  if (sidecars) {
    const sidecarsStat = safeLstat(sidecars)
    if (!sidecarsStat) {
      sidecarEntries = new Set()
    } else if (sidecarsStat.isDirectory()) {
      sidecarDirs.add(sidecars)
      try { sidecarEntries = new Set(readdirSync(sidecars)) } catch {}
    }
  }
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
      : (sidecarEntries && !sidecarEntries.has(name) && requirement === undefined)
          ? { files: [] }
          : sidecarFiles(sidecars, name, body, requirement, sidecarDirs)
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
    const blocked = !importConflict && refreshSkill({ store, prefix, desired, previous: manifest.files, previousModes: oldModes, report, dirCache: storeDirs })
    const conflict = importConflict || (blocked && `${name} as they were: the installed skill has local changes`)
    if (conflict) {
      if (requirement !== undefined) pendingSidecars.push(name)
      report.conflicts.push(conflict)
      if (blocked) report.kept.push(blocked)
      preserveSkill(name, previous)
      // Older manifests tracked installed files without recording sidecar requirements.
      const requiredFiles = installedAttachments(attachments.map(rel => rel.slice(prefix.length)), oldRequirements[name], requirement)
      const installed = requiredFiles?.length && previous.includes(skillPath)
        && requiredFiles.every(rel => regularFile(store, prefix + rel, storeDirs))
      if ((requirement === undefined || installed) && regularFile(store, skillPath, storeDirs)) keepLinks.add(name)
    } else {
      linkable.add(name)
      if (requirement) nextRequirements[name] = requirement
      for (const [rel, [, mode, digest]] of desired) {
        nextFiles[rel] = digest
        if (mode !== undefined) nextModes[rel] = mode
      }
    }
  }
  const links = destinations.flatMap(([agent, dir]) =>
    skills.flatMap(name => {
      if (localSkills.has(byName.get(name)?.id) || off(name, agent)) return []
      const link = join(dir, name)
      const target = join(store, "skills", name)
      if (linkable.has(name)) return [[link, target]]
      return keepLinks.has(name) && manifest.links[link] === target && lexists(link) ? [[link, target]] : []
    }),
  )
  if (skillScope && linkable.has(skillScope.name)) links.push(...projectLinks)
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
  const targetStats = new Map()
  for (const [rel, text] of files) {
    const path = join(store, rel)
    const ours = manifest.files[rel]
    const { linked, stat } = inspectPath(store, rel, storeDirs)
    if (linked || (stat && !stat.isFile())) {
      // Don't open a pipe or expose a blocked file through a project or skill link.
      targetStats.set(rel.startsWith("skills/") ? dirname(path) : path, null)
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
      continue
    }
    const desiredBytes = Buffer.isBuffer(text) ? text : Buffer.from(text)
    if (!stat) {
      writeFile(path, desiredBytes)
      nextFiles[rel] = hash(desiredBytes)
      report.written.push(path)
      continue
    }
    if (stat.size === desiredBytes.length) {
      const onDisk = readFileSync(path)
      if (onDisk.equals(desiredBytes)) {
        nextFiles[rel] = hash(desiredBytes)
        continue
      }
      const diskHash = hash(onDisk)
      if (!ours || diskHash !== ours) {
        report.kept.push(path)
        if (ours) nextFiles[rel] = ours
      } else {
        writeFile(path, desiredBytes)
        nextFiles[rel] = hash(desiredBytes)
        report.written.push(path)
      }
      continue
    }
    if (!ours) {
      report.kept.push(path)
      continue
    }
    const desiredHash = hash(desiredBytes)
    if (ours === desiredHash || hash(readFileSync(path)) !== ours) {
      report.kept.push(path)
      nextFiles[rel] = ours
    } else {
      writeFile(path, desiredBytes)
      nextFiles[rel] = desiredHash
      report.written.push(path)
    }
  }
  for (const [rel, ours] of Object.entries(manifest.files)) {
    if (files.has(rel)) continue
    if (rel.startsWith("skills/") && managedSkills.has(rel.split("/")[1])) continue
    const path = join(store, rel)
    if (!regularFile(store, rel, storeDirs)) {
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
    if (rel.startsWith("skills/")) pruneSkillDirs(store, path, storeDirs)
  }

  const nextLinks = {}
  // A normal sync updates the target only. Never recreate a removed checkout or a link the user deleted.
  if (localSkills.size) {
    for (const [link, target] of Object.entries(manifest.links)) {
      const name = basename(target)
      if (!localSkills.has(byName.get(name)?.id) || (!linkable.has(name) && !keepLinks.has(name))) continue
      if (destinations.some(([, dir]) => link === join(dir, name))) continue
      const match = projectFolders.find(([, folder]) => link.endsWith(sep + join(folder, name)))
      if (match && !off(name, match[0]) && readLink(link) === target) nextLinks[link] = target
    }
  }
  const linkDirs = new Set()
  let adopted
  for (const [link, target, projectLink] of links) {
    let targetStat = targetStats.get(target)
    if (targetStat === undefined) {
      targetStat = safeLstat(target) ?? null
      targetStats.set(target, targetStat)
    }
    if (!targetStat) continue
    const linkStat = safeLstat(link)
    if (linkStat) {
      const current = linkStat.isSymbolicLink() ? readlinkSync(link) : undefined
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
    const parent = dirname(link)
    if (!linkDirs.has(parent)) {
      mkdirSync(parent, { recursive: true })
      linkDirs.add(parent)
    }
    symlinkSync(target, link, targetStat.isDirectory() ? "dir" : "file")
    nextLinks[link] = target
    report.linked.push(link)
  }
  removeLinks(manifest, nextLinks, report.removed)
  const nextManifest = JSON.stringify({ skillsOnly, localSkills: localSkills.size ? Object.fromEntries(localSkills) : undefined, files: nextFiles, links: nextLinks, modes: nextModes, sidecarRequirements: nextRequirements, pendingSidecars, global: nextGlobal }, null, 2) + "\n"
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

export { skillCounts } from "./skill-counts.mjs"

/** Removes the links and the global instruction blocks Everyplace made, where nobody changed them. */
export function detach(store, home, env = {}) {
  const manifest = readOrNull(manifestFile(store))
  if (!manifest) return
  const previous = JSON.parse(manifest)
  removeLinks(previous, {}, [])
  writeGlobalInstructions({ texts: {}, home, env, previous: previous.global, report: { written: [], removed: [], held: [] } })
}

function removeLinks({ links, localSkills }, nextLinks, removed) {
  const local = new Set(Object.values(localSkills ?? {}))
  for (const [link, target] of Object.entries(links)) {
    if (nextLinks[link]) continue
    if (readLink(link) === target) {
      // Project links start at the physical cwd. A redirected parent now belongs to another checkout.
      if (local.has(basename(target)) && realpathSync(dirname(link)) !== dirname(link)) continue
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
