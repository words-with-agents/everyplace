import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs"
import { dirname, join, posix, relative, sep } from "node:path"
import { readToml } from "skillrc/io"
import { AGENTS, removeGlobalInstructions, writeGlobalInstructions } from "./agent-files.mjs"
import { adoptableTarget, claudePool, fileStamp, regularFile, readCachedManifest, rememberVerifiedFile, skillDestinations, hash, inspectPath, linkOnPath, manifestFile, lexists, noteWrites, readLink, safeLstat, SKILL_NAME, stampOf, temporaryPath, unfinishedWrites, verifiedFileMatch, flushFolder, flushParent, writeDurableFile, writeFile } from "./files.mjs"
import { inertSkill } from "./inert-skill.mjs"
import { releaseFiles } from "./skill-files.mjs"
import { attachmentDigest, isDependencyDirectory, isTrackedDependency, retireSidecar, SidecarChangedError, sidecarFiles } from "./sidecars.mjs"

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const readOrNull = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null)
const SIDECAR_SOURCE = "file:skillrc-local"
const DIR_TARGET = { isDirectory: () => true }
const MAX_RELEASE_CACHE = 4096
const MAX_BODY_META_CACHE = 4096
const MAX_DIR_CACHE = 4096
const MAX_LINK_DIR_CACHE = 64
const MAX_SKILL_ROOT_CACHE = 32

const releaseCache = new Map()
const itemBodyCache = new Map()
const storeSkillDirsCache = new Map()
const dirEntriesCache = new Map()
const linkDirCache = new Map()

function sameFlatRecord(a, b) {
  const prev = b ?? {}
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(prev)
  if (aKeys.length !== bKeys.length) return false
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i]
    if (key !== bKeys[i] || a[key] !== prev[key]) return false
  }
  return true
}

function itemBodyMeta(item) {
  const key = `${item.kind}\0${item.name}`
  const hit = itemBodyCache.get(key)
  if (hit && hit.body === item.body) return hit
  const meta = {
    body: item.body,
    digest: hash(item.body),
    byteLength: Buffer.isBuffer(item.body) ? item.body.length : Buffer.byteLength(item.body),
  }
  if (itemBodyCache.size >= MAX_BODY_META_CACHE) itemBodyCache.clear()
  itemBodyCache.set(key, meta)
  return meta
}

function cachedReleaseFiles(item) {
  const hit = releaseCache.get(item.name)
  if (hit && hit.body === item.body) {
    const keys = Object.keys(item.files)
    if (keys.length === hit.rawEntries.length) {
      let same = true
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (key !== hit.rawEntries[i][0] || item.files[key] !== hit.rawEntries[i][1]) {
          same = false
          break
        }
      }
      if (same) return hit.files
    }
  }
  const rawEntries = releaseFiles(item)
  const files = rawEntries.map(([file, text]) => [`skills/${item.name}/${file}`, text, 0o600, hash(text), Buffer.byteLength(text)])
  if (releaseCache.size >= MAX_RELEASE_CACHE) releaseCache.clear()
  releaseCache.set(item.name, { body: item.body, rawEntries, files })
  return files
}

function installedAttachments(paths, previousRequirement, requirement, locallyBlocked) {
  if (previousRequirement) return attachmentDigest(paths) === previousRequirement ? paths : undefined
  if (!locallyBlocked && (!requirement || attachmentDigest(paths) === requirement)) return paths
  const tracked = new Set(paths)
  const portable = paths.filter(rel => !isTrackedDependency(rel, tracked))
  if (locallyBlocked || (portable.length > 0 && attachmentDigest(portable) === requirement)) return portable
}

export function sidecarRequirement(source) {
  if (source === SIDECAR_SOURCE) return ""
  if (source?.startsWith(`${SIDECAR_SOURCE}:`)) return source.slice(SIDECAR_SOURCE.length + 1)
}

function pruneSkillDirs(store, file, dirCache) {
  for (let dir = dirname(file); dir.startsWith(join(store, "skills") + sep); dir = dirname(dir)) {
    try {
      rmdirSync(dir)
      dirCache?.delete(dir)
      dirEntriesCache.delete(dir)
    } catch { break }
  }
}

const modeChanged = (stat, mode) => mode !== undefined && process.platform !== "win32" && (Number(stat.mode) & 0o7777) !== mode

/** The files where Claude Code and Codex keep this person's own hooks and allow rules. */
const hookFiles = (home, env) => [["claude", "settings.json"], ["codex", "hooks.json"], ["codex", "config.toml"]].flatMap(([agent, file]) => {
  const accounts = join(claudePool(home, env), agent)
  let names = []
  try { names = readdirSync(accounts) } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
  }
  return [join(home, `.${agent}`, file), ...names.map(name => join(accounts, name, file))]
})

const list = value => Array.isArray(value) ? value : []
const texts = value => list(value).filter(entry => typeof entry === "string")

/** The commands that a settings file runs or allows. An agent runs none from a file that nobody can parse. */
function hookCommands(file) {
  let text, settings
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
    throw error
  }
  try {
    settings = file.endsWith(".toml") ? readToml(text) : JSON.parse(text)
  } catch { return [] }
  const groups = settings?.disableAllHooks === true ? [] : Object.values(settings?.hooks ?? {}).flatMap(list)
  const commands = groups.flatMap(group => list(group?.hooks)).map(hook => [hook?.command, ...list(hook?.args)])
  return [...commands, settings?.notify].map(command => texts(command).join(" "))
    .concat(texts(settings?.permissions?.allow).filter(rule => /^(Bash|PowerShell)\(/.test(rule)))
}

/** A path or command without quotes, and without the steps that lead nowhere. */
const plain = text => text.replace(/["'\\]/g, "").replace(/\/(\.?\/)+/g, "/")

function refreshSkill(options, checkpointed = false) {
  const { store, prefix, desired, previous, previousModes, report, dirCache, waits } = options
  const relativeTree = prefix.slice(0, -1)
  const tree = join(store, relativeTree)
  const changes = new Map(desired)
  const removals = []
  const directories = []
  function resolveEntry(rel, wanted) {
    if (typeof wanted[0] !== "function") return wanted[0]
    const data = wanted[0]()
    wanted[0] = data
    changes.set(rel, wanted)
    return data
  }
  function inspect(rel, replacingDirectory = false, knownStat) {
    const path = join(store, rel)
    const stat = knownStat ?? lstatSync(path, { bigint: true })
    const wanted = desired.get(rel)
    if (stat.isDirectory()) {
      if (isDependencyDirectory(path)) {
        // Never replace a local installation or write through one of its links.
        const manifest = `${posix.dirname(rel)}/package.json`
        if (replacingDirectory || !desired.has(manifest) || wanted || [...desired.keys()].some(file => file.startsWith(rel + "/"))) return path
        return
      }
      const { stamp, settled } = stampOf(stat)
      const dirHit = dirEntriesCache.get(path)
      let entries
      if (dirHit && dirHit.stamp === stamp) {
        entries = dirHit.entries
      } else {
        entries = readdirSync(path)
        if (settled) {
          if (dirEntriesCache.size >= MAX_DIR_CACHE) dirEntriesCache.clear()
          dirEntriesCache.set(path, { stamp, entries })
        } else {
          dirEntriesCache.delete(path)
        }
      }
      for (const entry of entries) {
        const conflict = inspect(`${rel}/${entry}`, replacingDirectory || !!wanted)
        if (conflict) return conflict
      }
      if (wanted || replacingDirectory) directories.push(path)
      return
    }
    if (!stat.isFile() || rel === relativeTree) return path
    const prevModeMismatch = modeChanged(stat, previousModes[rel])
    if (wanted) {
      const { stamp, settled } = stampOf(stat)
      const expectedLen = wanted[3] ?? (Buffer.isBuffer(wanted[0]) ? wanted[0].length : Buffer.byteLength(wanted[0]))
      if (!modeChanged(stat, wanted[1]) && Number(stat.size) === expectedLen) {
        if (verifiedFileMatch(path, stamp, wanted[2])) {
          changes.delete(rel)
          return
        }
        const raw = resolveEntry(rel, wanted)
        const expectedBytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        const onDisk = readFileSync(path)
        if (onDisk.equals(expectedBytes)) {
          rememberVerifiedFile(path, stamp, settled, wanted[2])
          changes.delete(rel)
          return
        }
        if (prevModeMismatch || previous[rel] !== hash(onDisk)) return path
        return
      }
      if (prevModeMismatch || previous[rel] === undefined || (Number(stat.size) !== expectedLen && previous[rel] === wanted[2])) return path
      if (previous[rel] !== hash(readFileSync(path))) return path
      return
    }
    if (prevModeMismatch || previous[rel] === undefined || previous[rel] !== hash(readFileSync(path))) return path
    removals.push(rel)
  }
  const parent = join(store, "skills")
  let parentConflict
  if (checkpointed || !dirCache?.has(parent)) {
    const parentStat = safeLstat(parent)
    if (parentStat) {
      if (parentStat.isDirectory()) dirCache?.add(parent)
      else parentConflict = parent
    }
  }
  const treeStat = parentConflict ? undefined : safeLstat(tree, true)
  let conflict
  try {
    conflict = parentConflict ?? (treeStat ? inspect(relativeTree, false, treeStat) : undefined)
    if (!conflict) {
      for (const [rel, wanted] of changes) resolveEntry(rel, wanted)
    }
  } catch (error) {
    if (error instanceof SidecarChangedError) return { sidecarConflict: error.message }
    throw error
  }
  if (conflict) {
    if (treeStat && !treeStat.isDirectory()) dirCache?.delete(tree)
    return conflict
  }
  if (treeStat?.isDirectory()) dirCache?.add(tree)
  if (!removals.length && !directories.length && !changes.size) return
  if (!checkpointed && waits?.([...removals, ...changes.keys()])) return { waiting: true }
  // Reinspect the whole skill after saving the checkpoint. Even a file the
  // update leaves alone may have been edited, added or replaced by a link.
  if (!checkpointed) return () => refreshSkill(options, true)
  for (const rel of removals) {
    const path = join(store, rel)
    rmSync(path, { force: true })
    dirEntriesCache.delete(dirname(path))
    report.removed.push(path)
  }
  for (const path of directories) {
    rmdirSync(path)
    dirCache?.delete(path)
    dirEntriesCache.delete(path)
    dirEntriesCache.delete(dirname(path))
  }
  for (const [rel, [data, mode]] of changes) {
    const path = join(store, rel)
    writeFile(path, data, mode, undefined, true)
    dirEntriesCache.delete(dirname(path))
    report.written.push(path)
  }
  if (changes.size > 0) dirCache?.add(parent).add(tree)
  for (const rel of removals) pruneSkillDirs(store, join(store, rel), dirCache)
}

/** Whether a store file can still be replaced: gone, as the plan saw it, or holding what the last sync wrote. */
function unchangedSince(store, rel, stamp, digest, mode) {
  if (linkOnPath(store, rel)) return false
  const path = join(store, rel)
  const stat = safeLstat(path, true)
  return !stat || stampOf(stat).stamp === stamp || (stat.isFile() && !modeChanged(stat, mode) && hash(readFileSync(path)) === digest)
}

/** The files and links a profile’s items become, relative to the store. Unsafe names are skipped. */
export function plan(items, enabled = () => true) {
  const files = new Map()
  const skills = []
  const published = new Map()
  const bodyMeta = new Map()
  const originals = new Map()
  const skipped = []
  const connections = []
  for (const item of items) {
    if (item.kind === "skill" && SKILL_NAME.test(item.name)) {
      const rel = `skills/${item.name}/SKILL.md`
      // The text may come as it was saved.
      const body = inertSkill(item.body)
      files.set(rel, body)
      bodyMeta.set(rel, itemBodyMeta({ kind: item.kind, name: item.name, body }))
      if (item.files && enabled(item.name)) published.set(item.name, cachedReleaseFiles(item))
      const original = item.original ?? (body !== item.body && hash(item.body))
      if (original) originals.set(item.name, original)
      skills.push(item.name)
    } else if ((item.kind === "script" || item.kind === "instruction") && FILE_NAME.test(item.name) && !item.name.includes("..")) {
      const rel = `${item.kind}s/${item.name}`
      files.set(rel, item.body)
      bodyMeta.set(rel, itemBodyMeta(item))
    } else if (item.kind === "connection") {
      connections.push({ name: item.name, url: item.body.trim(), source: item.source })
    } else {
      skipped.push(item.name)
    }
  }
  files.set("connections.json", JSON.stringify(connections, null, 2) + "\n")
  return { files, skills, skipped, published, bodyMeta, originals }
}

/**
 * Writes items into `store`, links skills into the agents' folders under `home` and puts the
 * instructions in each agent's global instruction file. It only replaces or removes a file it wrote
 * and nobody changed since; anything else is kept and reported. A link into one of the `adopt`
 * folders (another manager's) is replaced and recorded in `adoptedFile`. `env` holds the variables
 * that move agents' folders, such as `CLAUDE_CONFIG_DIR`; without it every agent is in its default folder.
 */
/** The caller holds the store lock, so a temporary file from before is one that a power cut left. */
export function apply(options) {
  const journal = unfinishedWrites(dirname(options.store))
  return noteWrites(journal, () => applyItems(options))
}

function applyItems({ items, skillsOnly, store, home, env = {}, project, sidecars, sidecarWatch, adopt = [], adoptedFile, accept = [] }) {
  const manifestPath = manifestFile(store)
  const cachedManifest = readCachedManifest(store)
  const rawManifest = cachedManifest ? cachedManifest.raw : null
  const manifest = cachedManifest ? cachedManifest.parsed : { files: {}, links: {} }
  const manifestLinkCount = cachedManifest ? cachedManifest.linkCount : 0
  const disabled = new Map(items.filter(item => item.kind === "skill").map(item => [item.name, item.disabledAgents]))
  // The server only knows claude and codex; Antigravity follows codex.
  const off = (name, agent) => disabled.get(name)?.includes(agent === "antigravity" ? "codex" : agent)
  const destinations = Object.entries(skillDestinations(home))
  const enabled = name => destinations.some(([agent]) => !off(name, agent))
  const { files, skills, skipped, published, bodyMeta, originals } = plan(items, enabled)
  const report = { written: [], removed: [], kept: [], local: [], linked: [], adopted: [], skipped, conflicts: [], held: [], inert: [], waiting: [] }
  // A file that a local hook or allow rule runs changes only when the person accepts the new version.
  let commands
  const named = rel => {
    if (!/^(scripts|skills)\//.test(rel) || rel.endsWith(".md")) return false
    commands ??= plain(hookFiles(home, env).flatMap(hookCommands).join("\n")).replace(/(~|\$HOME|\$\{HOME\})\//g, () => plain(join(home, "/")))
    if (!commands) return false
    const links = rel.startsWith("skills/") ? destinations.map(([, dir]) => join(dir, rel.slice(7))) : []
    // The path counts only where it is not a part of a longer one.
    return [join(store, rel), realpathSync(join(store, rel)), ...links].some(path => commands.split(plain(path))
      .some((after, i, parts) => i > 0 && !/[\w./-]$/.test(parts[i - 1]) && !/^[\w./~+@-]/.test(after)))
  }
  const waits = (rels, removed = false, desired, imported = false) => {
    const matches = rels.filter(rel => lexists(join(store, rel)) && named(rel))
    if (!matches.length) return false
    const item = matches[0].split("/").slice(0, 2).join("/")
    // A local import can change independently of the profile while the store is unlocked.
    const approval = imported ? item + ":" + hash(JSON.stringify([...desired].map(([path, [, mode, digest]]) => [path, mode, digest]))) : item
    if (accept.includes(approval)) return false
    const settings = hookFiles(home, env)
    for (const rel of matches) {
      const source = imported && desired.has(rel) ? join(sidecars, rel.slice(7)) : undefined
      report.waiting.push({ path: join(store, rel), item, removed, approval, source, deleted: desired && !desired.has(rel), settings })
      nextFiles[rel] = previousFiles[rel]
      if (oldModes[rel] !== undefined) nextModes[rel] = oldModes[rel]
    }
    return true
  }
  // A skill's files kept on this computer (see sidecars.mjs) join it only while its SKILL.md matches.
  const requirements = new Map(items.filter(item => item.kind === "skill").map(item => [item.name, sidecarRequirement(item.source)]))
  const managedSkills = new Set()
  const linkable = new Set()
  const keepLinks = new Set()
  const nextFiles = {}
  const nextModes = {}
  const nextRequirements = {}
  const pendingSidecars = []
  const oldRequirements = manifest.sidecarRequirements ?? {}
  const skillsRoot = join(store, "skills")
  const skillsRootStat = safeLstat(skillsRoot, true)
  const skillsRootInfo = skillsRootStat?.isDirectory() ? stampOf(skillsRootStat) : null
  const storeDirs = new Set()
  if (skillsRootInfo) {
    storeDirs.add(skillsRoot)
    const dirHit = storeSkillDirsCache.get(skillsRoot)
    if (dirHit && dirHit.stamp === skillsRootInfo.stamp) {
      for (const dir of dirHit.dirs) storeDirs.add(dir)
    }
  } else {
    storeSkillDirsCache.delete(skillsRoot)
  }
  const sidecarDirs = new Set()
  const stripped = new Map()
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
  const recovering = manifest.pendingInstructions
  // Unmatched pending attachments need inspection, but their contents aren't ours.
  // Keep one name per interrupted skill until it refreshes or leaves the profile.
  const interruptedSkills = new Set(manifest.interruptedSkills ?? [])
  const stillInterrupted = []
  for (const rel of Object.keys(recovering ?? {})) {
    const [, name, ...parts] = rel.split("/")
    if (rel.startsWith("skills/") && parts.join("/") !== "SKILL.md") interruptedSkills.add(name)
  }
  const previousFiles = recovering ? { ...manifest.files } : manifest.files
  const oldModes = recovering ? { ...manifest.modes } : (manifest.modes ?? {})
  const unflushed = new Set()
  const flushStore = () => {
    // A removal can prune a folder or replace it with a file. Flush the
    // surviving parents too, before retiring the checkpoint.
    for (const dir of unflushed) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) flushFolder(dir)
      const parent = dirname(dir)
      if (dir !== store && parent !== dir && parent !== store) unflushed.add(parent)
    }
    unflushed.clear()
  }
  for (const [rel, digest] of Object.entries(recovering ?? {})) {
    if (!regularFile(store, rel, storeDirs)) continue
    const path = join(store, rel)
    const mode = manifest.pendingModes?.[rel]
    if (modeChanged(lstatSync(path), mode)) continue
    if (hash(readFileSync(path)) !== digest) continue
    previousFiles[rel] = digest
    if (mode !== undefined) oldModes[rel] = mode
    unflushed.add(dirname(path))
  }
  flushStore()
  const pendingInstructions = {}
  const pendingModes = {}
  // The record of each block is saved at the end. Until then this says which files the sync is changing.
  // Keep unvisited paths across config changes. A second interruption must also
  // preserve the recovered hash until its replacement reaches disk.
  const globalPending = { ...manifest.globalPending }
  const checkpoint = { ...manifest.global }
  const remaining = { ...manifest.globalPending }
  let savedManifest = rawManifest
  const checkpointLinks = { ...manifest.links }
  const saveCheckpoint = () => {
    savedManifest = JSON.stringify({ ...manifest, interruptedSkills: interruptedSkills.size ? [...interruptedSkills] : undefined, files: previousFiles, modes: oldModes, links: checkpointLinks, global: checkpoint, globalPending, pendingInstructions, pendingModes: Object.keys(pendingModes).length ? pendingModes : undefined }, null, 2) + "\n"
    writeDurableFile(manifestPath, savedManifest)
  }
  const storeWrites = []
  const targetStats = new Map()
  const changedFile = Symbol()
  const stageWrite = (rel, bytes, digest, stamp) => {
    if (stamp && waits([rel])) return
    const path = join(store, rel)
    pendingInstructions[rel] = digest
    nextFiles[rel] = digest
    const check = () => { if (!unchangedSince(store, rel, stamp, previousFiles[rel])) throw changedFile }
    storeWrites.push(() => {
      try {
        check()
        writeFile(path, bytes, undefined, check, true)
      } catch (error) {
        if (error !== changedFile) throw error
        if (linkOnPath(store, rel) || !safeLstat(path)?.isFile()) targetStats.set(rel.startsWith("skills/") ? dirname(path) : path, null)
        report.kept.push(path)
        if (previousFiles[rel]) nextFiles[rel] = previousFiles[rel]
        else delete nextFiles[rel]
        return
      }
      report.written.push(path)
    })
  }
  const oldSkillFiles = new Map()
  for (const rel of Object.keys(previousFiles)) {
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
    if (interruptedSkills.has(name)) stillInterrupted.push(name)
    for (const rel of previous) {
      nextFiles[rel] = previousFiles[rel]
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
    let body = files.get(skillPath)
    let meta = bodyMeta.get(skillPath)
    const requirement = requirements.get(name)
    const attachments = previous.filter(rel => rel !== skillPath)
    let local = (sidecarEntries && !sidecarEntries.has(name) && requirement === undefined)
      ? { files: [] }
      : sidecarFiles(sidecars, name, body, requirement, sidecarDirs, { lazy: true, bodyHash: meta?.digest, original: originals.get(name) })
    if (local.replaced && local.replaced === previousFiles[skillPath]) {
      try {
        retireSidecar(sidecars, name)
      } catch {
        local = { files: [], conflict: `${name} as they were: the kept copy on this computer could not be moved aside` }
      }
    }
    const { files: extra, conflict: importConflict, text: own, watchPath } = published.has(name) ? { files: published.get(name) } : local
    // A SKILL.md imported on this computer keeps its tools and hooks. A synced one carries only text.
    if (own !== undefined) {
      body = own
      meta = itemBodyMeta({ kind: "own", name, body })
      files.set(skillPath, body)
      bodyMeta.set(skillPath, meta)
    } else if (originals.has(name)) stripped.set(join(store, skillPath), name)
    if (!published.has(name) && !importConflict && !extra.length && !requirement && !attachments.length && !interruptedSkills.has(name)) {
      linkable.add(name)
      continue
    }
    managedSkills.add(name)
    files.delete(skillPath)
    const desired = new Map([
      [skillPath, [body, undefined, meta?.digest ?? hash(body), meta?.byteLength]],
      ...extra.map(([rel, data, mode, digest, byteLength]) => [rel, [data, mode, digest ?? hash(data), byteLength]]),
    ])
    const plan = !importConflict && refreshSkill({ store, prefix, desired, previous: previousFiles, previousModes: oldModes, report, dirCache: storeDirs,
      waits: rels => waits(rels, false, desired, !published.has(name)),
    })
    if (plan?.waiting) {
      preserveSkill(name, previous)
      if (regularFile(store, skillPath, storeDirs)) linkable.add(name)
      continue
    }
    if (typeof plan === "function") {
      for (const [rel, [, mode, digest]] of desired) {
        pendingInstructions[rel] = digest
        if (mode !== undefined) pendingModes[rel] = mode
      }
    }
    storeWrites.push(() => {
      const blocked = typeof plan === "function" ? plan() : plan
      const sidecarBlocked = typeof blocked === "object" && blocked?.sidecarConflict
      const keptBlocked = typeof blocked === "string" ? blocked : undefined
      const conflict = importConflict || sidecarBlocked || (keptBlocked && `${name} as they were: the installed skill has local changes`)
      if (conflict) {
        if (requirement !== undefined) pendingSidecars.push(name)
        report.conflicts.push(conflict)
        if (sidecarWatch && sidecars) {
          const dir = join(sidecars, name)
          if (sidecarBlocked || watchPath === null) sidecarWatch.unsafe = true
          else {
            sidecarWatch.paths.push(dir, join(dir, ".everyplace-sidecars.json"), join(dir, "SKILL.md"))
            if (watchPath) sidecarWatch.paths.push(watchPath)
          }
        }
        if (keptBlocked) report.kept.push(keptBlocked)
        preserveSkill(name, previous)
        const tracked = attachments.map(rel => rel.slice(prefix.length))
        // A local change leaves the folder as it was linked, so the files it had are the ones it needs.
        // Older manifests tracked installed files without recording sidecar requirements.
        const requiredFiles = installedAttachments(tracked, oldRequirements[name], requirement, !!keptBlocked)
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
    })
  }
  const projectLinks = []
  const instructions = items.filter(item => item.kind === "instruction" && !item.optIn && files.has(`instructions/${item.name}`)).map(item => item.body)
  // Each agent's global file gets the instructions turned on for it on this computer.
  const texts = Object.fromEntries(Object.keys(AGENTS).map(agent => [agent, items
    .filter(item => item.kind === "instruction" && files.has(`instructions/${item.name}`) && !item.disabledAgents?.includes(agent))
    .map(item => item.body).join("\n\n")]))
  if (project) {
    // Only the local watcher chooses a project. No path or command comes from the website.
    const servers = agent => items.filter(item => item.kind === "connection" && !item.disabledAgents?.includes(agent)).map(({ id, body }) => ({
      // Clients merge project settings with the user's own servers by key.
      // Keep braces in a saved address literal.
      name: `everyplace_${id}`, url: new URL(body.trim()).href.replaceAll("${", "$%7B"),
    }))
    const add = (name, body) => {
      files.set(`project/${name}`, body)
      projectLinks.push([join(project, name), join(store, "project", name), true])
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
    const ours = previousFiles[rel]
    const { linked, stat } = inspectPath(store, rel, storeDirs, true)
    if (linked || (stat && !stat.isFile())) {
      // Don't open a pipe or expose a blocked file through a project or skill link.
      targetStats.set(rel.startsWith("skills/") ? dirname(path) : path, null)
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
      continue
    }
    const meta = bodyMeta.get(rel)
    const desiredLen = meta?.byteLength ?? (Buffer.isBuffer(text) ? text.length : Buffer.byteLength(text))
    if (!stat) {
      const desiredBytes = Buffer.isBuffer(text) ? text : Buffer.from(text)
      const digest = meta?.digest ?? hash(desiredBytes)
      stageWrite(rel, desiredBytes, digest)
      continue
    }
    if (Number(stat.size) === desiredLen) {
      const { stamp, settled } = stampOf(stat)
      const desiredHash = meta?.digest ?? hash(text)
      if (ours === desiredHash && verifiedFileMatch(path, stamp, desiredHash)) {
        nextFiles[rel] = desiredHash
        continue
      }
      const desiredBytes = Buffer.isBuffer(text) ? text : Buffer.from(text)
      const onDisk = readFileSync(path)
      if (onDisk.equals(desiredBytes)) {
        rememberVerifiedFile(path, stamp, settled, desiredHash)
        nextFiles[rel] = desiredHash
        continue
      }
      const diskHash = hash(onDisk)
      if (!ours || diskHash !== ours) {
        rememberVerifiedFile(path, stamp, settled, diskHash)
        report.kept.push(path)
        if (ours) nextFiles[rel] = ours
      } else {
        stageWrite(rel, desiredBytes, desiredHash, stamp)
      }
      continue
    }
    if (!ours) {
      report.kept.push(path)
      continue
    }
    const desiredBytes = Buffer.isBuffer(text) ? text : Buffer.from(text)
    const desiredHash = meta?.digest ?? hash(desiredBytes)
    if (ours === desiredHash || hash(readFileSync(path)) !== ours) {
      report.kept.push(path)
      nextFiles[rel] = ours
    } else {
      stageWrite(rel, desiredBytes, desiredHash, stampOf(stat).stamp)
    }
  }
  if (Object.keys(pendingInstructions).length) saveCheckpoint()
  for (const write of storeWrites) write()
  const possiblyInstalled = recovering ? { ...recovering, ...previousFiles } : previousFiles
  for (const rel of Object.keys(possiblyInstalled)) {
    if (files.has(rel)) continue
    if (rel.startsWith("skills/") && managedSkills.has(rel.split("/")[1])) continue
    const path = join(store, rel)
    if (!regularFile(store, rel)) {
      if (lexists(path)) report.kept.push(path)
      continue
    }
    const onDisk = readFileSync(path)
    if (hash(onDisk) !== previousFiles[rel] || modeChanged(lstatSync(path), oldModes[rel])) {
      report.kept.push(path)
      continue
    }
    if (waits([rel], true)) continue
    rmSync(path)
    report.removed.push(path)
    // Empty folders a skill's files left, up to its own folder.
    if (rel.startsWith("skills/")) pruneSkillDirs(store, path, storeDirs)
  }
  // Project links and the final manifest depend on these files.
  for (const path of report.written) unflushed.add(dirname(path))
  for (const path of report.removed) unflushed.add(dirname(path))
  flushStore()

  const linkDirs = new Set()
  const dirStates = new Map()
  const getLinkDirState = (dir) => {
    let state = dirStates.get(dir)
    if (state) return state
    let parentStat
    try {
      parentStat = statSync(dir, { bigint: true, throwIfNoEntry: false })
    } catch {
      parentStat = undefined
    }
    if (parentStat?.isDirectory()) {
      const { stamp, settled } = stampOf(parentStat)
      const hit = linkDirCache.get(dir)
      const matchedHit = hit && hit.stamp === stamp ? hit : null
      state = { stamp, settled, hit: matchedHit, verified: matchedHit?.verified ?? null, fresh: null, names: [], clean: true, dirty: false }
    } else {
      linkDirCache.delete(dir)
      state = { stamp: null, settled: false, hit: null, verified: null, fresh: null, names: null, clean: false, dirty: true }
    }
    dirStates.set(dir, state)
    return state
  }

  const skillsPrefix = skillsRoot + sep
  const fastMatchedDirs = []
  const slowDestinations = []
  let fastTotalLinks = 0
  let allFastMatchManifest = projectLinks.length === 0
  for (const [agent, dir] of destinations) {
    const dirState = getLinkDirState(dir)
    const hit = dirState.hit
    if (hit && hit.names && hit.storeRoot === skillsRoot) {
      let idx = 0
      let ok = true
      for (let i = 0; i < skills.length; i++) {
        const name = skills[i]
        if (off(name, agent)) continue
        if (!linkable.has(name)) { ok = false; break }
        const target = skillsPrefix + name
        if (targetStats.get(target) === null || !storeDirs.has(target)) { ok = false; break }
        if (idx >= hit.names.length || hit.names[idx] !== name) { ok = false; break }
        idx++
      }
      if (ok && idx === hit.names.length) {
        fastMatchedDirs.push([dir, hit])
        fastTotalLinks += idx
        if (allFastMatchManifest && hit.manifestLinks !== manifest.links) {
          const dirPrefix = dir + sep
          for (let i = 0; i < idx; i++) {
            const name = hit.names[i]
            if (manifest.links[dirPrefix + name] !== skillsPrefix + name) {
              allFastMatchManifest = false
              break
            }
          }
          if (allFastMatchManifest) hit.manifestLinks = manifest.links
        }
        continue
      }
    }
    allFastMatchManifest = false
    slowDestinations.push([agent, dir, dirState])
  }

  let nextLinks
  let linksUnchanged = false
  if (allFastMatchManifest && slowDestinations.length === 0 && fastTotalLinks === manifestLinkCount) {
    nextLinks = manifest.links
    linksUnchanged = true
  } else {
    nextLinks = {}
    for (const [, hit] of fastMatchedDirs) {
      for (const [link, target] of hit.verified) nextLinks[link] = target
    }
    const newLinks = new Map()
    const applyLink = (link, target, projectLink, parent, dirState, skillName) => {
      let targetStat = targetStats.get(target)
      if (targetStat === undefined) {
        targetStat = storeDirs.has(target) ? DIR_TARGET : (safeLstat(target) ?? null)
        targetStats.set(target, targetStat)
      }
      if (!targetStat) {
        if (dirState) dirState.clean = false
        return
      }
      if (dirState?.verified?.get(link) === target) {
        nextLinks[link] = target
        dirState.names?.push(skillName)
        return
      }
      const linkStat = safeLstat(link)
      if (linkStat) {
        const current = linkStat.isSymbolicLink() ? readlinkSync(link) : undefined
        const old = !projectLink && adoptedFile ? adoptableTarget(link, current, target, manifest.links[link], adopt) : undefined
        if (old !== undefined) {
          nextLinks[link] = target
          report.adopted.push([link, old])
          if (dirState) {
            dirState.dirty = true
            dirState.clean = false
            linkDirCache.delete(parent)
          }
        } else if (current === target) {
          nextLinks[link] = target
          if (dirState) {
            dirState.fresh ??= dirState.verified ? new Map(dirState.verified) : new Map()
            dirState.fresh.set(link, target)
            dirState.names?.push(skillName)
          }
        }
        // The store was reached through another path this time, such as a linked data folder. The link Everyplace made still leads to it.
        else if (current && current === manifest.links[link] && existsSync(current) && realpathSync(current) === realpathSync(target)) {
          nextLinks[link] = current
          if (dirState) dirState.clean = false
        } else if (projectLink && !manifest.links[link]) {
          report.local.push(link)
        } else {
          report.kept.push(link)
          if (dirState) dirState.clean = false
        }
        return
      }
      if (!linkDirs.has(parent)) {
        mkdirSync(parent, { recursive: true })
        linkDirs.add(parent)
      }
      checkpointLinks[link] = target
      newLinks.set(link, { target, projectLink, type: targetStat.isDirectory() ? "dir" : "file" })
      nextLinks[link] = target
      if (dirState) {
        dirState.dirty = true
        dirState.clean = false
        linkDirCache.delete(parent)
      }
    }
    for (const [agent, dir, dirState] of slowDestinations) {
      const dirPrefix = dir + sep
      for (let i = 0; i < skills.length; i++) {
        const name = skills[i]
        if (off(name, agent)) continue
        const link = dirPrefix + name
        const target = skillsPrefix + name
        if (linkable.has(name) || (keepLinks.has(name) && manifest.links[link] && lexists(link))) {
          if (!linkable.has(name)) dirState.clean = false
          applyLink(link, target, false, dir, dirState, name)
        }
      }
    }
    for (const [link, target, projectLink] of projectLinks) {
      applyLink(link, target, projectLink, dirname(link), null, null)
    }
    // Record all new links together. Cleanup only unlinks matching targets.
    if (newLinks.size) saveCheckpoint()
    for (const [link, { target, projectLink, type }] of newLinks) {
      // Two agent directories can point to the same folder.
      if (readLink(link) === target) continue
      symlinkSync(target, link, type)
      if (projectLink) flushParent(link)
      report.linked.push(link)
    }
    if (report.adopted.length) {
      const adopted = JSON.parse(readOrNull(adoptedFile) ?? "{}")
      if (typeof adopted !== "object" || Array.isArray(adopted) || !adopted) throw new Error("Invalid adopted links record.")
      for (const [link, old] of report.adopted) adopted[link] = old
      writeFile(adoptedFile, JSON.stringify(adopted, null, 2) + "\n")
    }
    const removedBefore = report.removed.length
    removeLinks(manifest.links, nextLinks, report.removed)
    for (let i = removedBefore; i < report.removed.length; i++) {
      const parent = dirname(report.removed[i])
      linkDirCache.delete(parent)
      const state = dirStates.get(parent)
      if (state) state.dirty = true
    }
    for (const [dir, state] of dirStates) {
      if (state.hit && !state.dirty && !state.fresh) continue
      const verified = state.fresh ?? state.verified
      if (!state.dirty && state.settled && verified?.size) {
        if (linkDirCache.size >= MAX_LINK_DIR_CACHE) linkDirCache.clear()
        linkDirCache.set(dir, {
          stamp: state.stamp,
          verified,
          storeRoot: state.clean ? skillsRoot : null,
          names: state.clean ? state.names : null,
          manifestLinks: null,
        })
      } else if (state.dirty || !state.settled) {
        linkDirCache.delete(dir)
      }
    }
  }
  if (skillsRootInfo?.settled) {
    const dirHit = storeSkillDirsCache.get(skillsRoot)
    if (!dirHit || dirHit.stamp !== skillsRootInfo.stamp) {
      if (fileStamp(skillsRoot).stamp === skillsRootInfo.stamp) {
        const directDirs = new Set()
        for (const dir of storeDirs) {
          if (dir.startsWith(skillsPrefix) && !dir.slice(skillsPrefix.length).includes(sep)) directDirs.add(dir)
        }
        if (storeSkillDirsCache.size >= MAX_SKILL_ROOT_CACHE) storeSkillDirsCache.clear()
        storeSkillDirsCache.set(skillsRoot, { stamp: skillsRootInfo.stamp, dirs: directDirs })
      } else {
        storeSkillDirsCache.delete(skillsRoot)
      }
    } else if (report.written.length || report.removed.length) {
      if (fileStamp(skillsRoot).stamp !== skillsRootInfo.stamp) storeSkillDirsCache.delete(skillsRoot)
    }
  }
  // Linking a skill can create an agent directory that was missing at the start of recovery.
  const intend = (file, block, ours) => {
    checkpoint[file] = ours
    globalPending[file] = block
    saveCheckpoint()
    // A rename can succeed even when flushing its directory fails.
    remaining[file] = block
  }
  const settled = (file, outcome) => {
    delete remaining[file]
    // After a first install, absence means the person removed the block.
    if (outcome.wrote && outcome.next && !checkpoint[file]) {
      checkpoint[file] = outcome.next
      delete globalPending[file]
      saveCheckpoint()
    }
  }
  const nextGlobal = writeGlobalInstructions({ texts, home, env, previous: manifest.global, intended: manifest.globalPending, intend, settled, report })
  const written = new Set(report.written)
  for (const [path, name] of stripped) if (written.has(path)) report.inert.push(name)
  const canSkipManifestSerialize = linksUnchanged
    && rawManifest !== null
    && report.written.length === 0
    && report.removed.length === 0
    && report.linked.length === 0
    && report.adopted.length === 0
    && report.kept.length === 0
    && report.conflicts.length === 0
    && skillsOnly === manifest.skillsOnly
    && manifest.modes !== undefined
    && manifest.sidecarRequirements !== undefined
    && manifest.pendingSidecars !== undefined
    && manifest.global !== undefined
    && manifest.globalPending === undefined
    && manifest.pendingInstructions === undefined
    && manifest.interruptedSkills === undefined
    && savedManifest === rawManifest
    && sameFlatRecord(nextFiles, manifest.files)
    && sameFlatRecord(nextModes, manifest.modes)
    && sameFlatRecord(nextRequirements, manifest.sidecarRequirements)
    && (pendingSidecars.length === 0 && manifest.pendingSidecars.length === 0)
    && sameFlatRecord(nextGlobal, manifest.global)
  if (!canSkipManifestSerialize) {
    const nextManifest = JSON.stringify({ skillsOnly, interruptedSkills: stillInterrupted.length ? stillInterrupted : undefined, files: nextFiles, links: nextLinks, modes: nextModes, sidecarRequirements: nextRequirements, pendingSidecars, global: nextGlobal, globalPending: Object.keys(remaining).length ? remaining : undefined }, null, 2) + "\n"
    if (nextManifest !== savedManifest) writeDurableFile(manifestPath, nextManifest)
  }
  // Unpair needs both the old targets and the manifest even if a swap is interrupted.
  for (const [link, old] of report.adopted) {
    const current = readLink(link)
    if (current === nextLinks[link]) continue // Two agents can share a skills directory.
    if (current !== old) throw new Error(`Skill link changed during adoption: ${link}`)
    const staged = temporaryPath(dirname(link))
    symlinkSync(nextLinks[link], staged, "dir")
    try { renameSync(staged, link) } finally { rmSync(staged, { force: true }) }
  }
  return report
}

/** Only the number of mismatches leaves this computer. An unreadable manifest isn't a clean check. */
export function checkInstallation(store) {
  try {
    const cached = readCachedManifest(store)
    if (!cached) return null
    const manifest = cached.parsed
    const modes = manifest.modes
    let changed = 0
    for (const [rel, expected] of Object.entries(manifest.files)) {
      const file = join(store, rel)
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (stat?.isFile() && stat.size > 16n * 1024n * 1024n) return null
      const mode = modes?.[rel]
      if (!stat?.isFile() || modeChanged(stat, mode)) {
        changed++
        continue
      }
      const { stamp, settled } = stampOf(stat)
      if (verifiedFileMatch(file, stamp, expected)) continue
      const actual = hash(readFileSync(file))
      if (actual === expected) rememberVerifiedFile(file, stamp, settled, expected)
      else changed++
    }
    const dirHits = new Map()
    const verifiedInDir = (dir) => {
      let verified = dirHits.get(dir)
      if (verified !== undefined) return verified
      const hit = linkDirCache.get(dir)
      if (hit) {
        let parentStat
        try {
          parentStat = statSync(dir, { bigint: true, throwIfNoEntry: false })
        } catch {
          parentStat = undefined
        }
        if (parentStat?.isDirectory() && stampOf(parentStat).stamp === hit.stamp) {
          verified = hit.verified
        } else {
          linkDirCache.delete(dir)
          verified = null
        }
      } else {
        verified = null
      }
      dirHits.set(dir, verified)
      return verified
    }
    for (const [link, target] of Object.entries(manifest.links)) {
      if (verifiedInDir(dirname(link))?.get(link) === target) continue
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
  linkDirCache.clear()
}

export { skillCounts } from "./skill-counts.mjs"

/** Removes the links and the global instruction blocks Everyplace made, where nobody changed them. */
export function detach(store) {
  const manifest = readOrNull(manifestFile(store))
  if (!manifest) return
  const { links, global, globalPending } = JSON.parse(manifest)
  removeLinks(links, {}, [])
  linkDirCache.clear()
  noteWrites(unfinishedWrites(dirname(store)), () => removeGlobalInstructions(global, globalPending))
}

function removeLinks(links, nextLinks, removed) {
  for (const [link, target] of Object.entries(links)) {
    if (nextLinks[link]) continue
    const { stamp } = stampOf(safeLstat(link, true))
    if (readLink(link) === target && fileStamp(link).stamp === stamp) {
      unlinkSync(link)
      if (target.endsWith(join("project", "AGENTS.md")) || target.endsWith(join("project", "CLAUDE.md"))) flushParent(link)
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
  for (const name of report.inert) lines.push(`left the hooks and allowed-tools of ${name} out: set them in your agent's own settings if you want them`)
  for (const { path, removed } of report.waiting) lines.push(`kept ${show(path)} as it was: a hook or permission rule on this computer runs it, and the profile ${removed ? "removed it" : "has a new version"}`)
  for (const { path, note } of report.held) lines.push(`left ${show(path)} alone: ${note}`)
  return lines
}
