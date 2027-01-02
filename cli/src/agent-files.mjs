// Each agent's global instruction file and its memory, at the paths whohosts/paths
// names. The profile’s instructions go into a marked block of the instruction file; the user's own
// text around it is never touched. Memory is only read. Nothing here fails a sync: an agent whose
// file can't be written, or that the user took back, is reported and left alone.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { join, relative } from "node:path"
import { agentLocations } from "whohosts/paths"
import { fileStamp, hash, manifestFile, ownPrefix, realNow, stampOf, flushParent, writeDurableFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

/** Everyplace's agent ids (app/utils/agents.ts) and the whohosts id of each. */
export const AGENTS = { codex: "codex", claude: "claude-code", gemini: "gemini-cli", antigravity: "antigravity-cli" }

const BEGIN = "<!-- everyplace:begin (edit in Everyplace; text outside this block is yours)"
const END = "<!-- everyplace:end -->"
const BLOCK = /<!-- everyplace:begin[^\n]*-->\n[\s\S]*?<!-- everyplace:end -->\n?/
const SEPARATOR = / separator=(new|[012]) -->$/
/** The most of one file a computer shares: what a session loads of Claude Code's MEMORY.md. */
const MAX_SHARED = 25 * 1024
/** The most text one report shares across every file, so a report stays small. */
const MAX_SHARED_TOTAL = 100 * 1024
const MAX_MEMORY_FILES = 20
const MEMORY_DIRS_TTL = 300_000
const MAX_CACHE_ENTRIES = 64
const MAX_MEMORY_CACHE_ENTRIES = 256
const MAX_EMPTY_MEMORY_DIRS = 4096

const manifestCache = new Map()
const instructionCache = new Map()
const memoryDirsCache = new Map()
const memoryIndexCache = new Map()
const emptyMemoryDirsCache = new Map()
const memorySummaryCache = new Map()

export const locations = (agent, home, env = {}, cwd = home) => agentLocations(AGENTS[agent], { home, env, cwd })

/**
 * Where an agent's instruction file is. A launcher can give a session its own config folder whose
 * instruction file links to the agent's usual one; that usual file is then the one to read and write.
 */
function instructionsAt(agent, home, env) {
  const at = locations(agent, home, env)
  const usual = locations(agent, home)
  const file = at.instructions?.file
  const to = usual.instructions?.file
  if (!file || !to || file === to || !lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return at
  const linked = lstatSync(to, { throwIfNoEntry: false })?.isFile() && existsSync(file) && realpathSync(file) === realpathSync(to)
  return linked ? usual : at
}

/** The block Everyplace wrote in each file, by hash; `null` where the user removed it. */
export function managedBlocks(store) {
  const file = manifestFile(store)
  const { stamp, settled } = fileStamp(file)
  if (stamp === "missing") return {}
  const hit = manifestCache.get(file)
  if (hit && hit.stamp === stamp) return hit.value
  const value = JSON.parse(readFileSync(file, "utf8")).global ?? {}
  if (settled) {
    if (manifestCache.size >= MAX_CACHE_ENTRIES) manifestCache.clear()
    manifestCache.set(file, { stamp, value })
  } else {
    manifestCache.delete(file)
  }
  return value
}

const bytes = text => Buffer.from(text, "latin1")

/** Why Everyplace leaves an agent's instruction file alone, or nothing when it may write it. */
function hold(stat, found, ours) {
  if (stat?.isSymbolicLink()) return "symlink"
  if (stat && !stat.isFile()) return "not-a-file"
  if (ours === null || (ours && !found)) return "removed"
  if (found && hash(bytes(found)) !== ours) return "edited"
}

const NOTES = {
  symlink: "it is a symlink, so Everyplace doesn't write through it",
  "not-a-file": "it is not a regular file",
  removed: "you removed Everyplace's block, so it stays out on this computer",
  edited: "you edited Everyplace's block on this computer",
}

/**
 * Writes `texts[agent]` as Everyplace's block in the instruction file of every agent whose config
 * folder exists, and removes the block where an agent's text is empty. `previous` maps each file to
 * the hash of the block Everyplace last wrote there; the returned map is the next one. A file that
 * is a link, a block the user edited, and a block the user removed are left alone; a removed block
 * stays out until the agent is turned off and on again for this computer. Each one and each error
 * goes to `report.held` and never makes the sync a conflict. A file this run doesn't visit, because
 * the agent's folder is somewhere else this time, keeps its entry: without it the block would later
 * look like the user's edit.
 *
 * `intend(file, hash, ours)` is called before a file changes, with the hash of the block it will hold or
 * `null` for none, and the recovered ownership before the change. `intended` is what a sync that lost power saved: a file in
 * that state is Everyplace's work and not the user's edit.
 */
export function writeGlobalInstructions({ texts, home, env, previous = {}, intended = {}, intend, settled, report }) {
  const next = { ...previous }
  for (const agent of Object.keys(AGENTS)) {
    let file = locations(agent, home, env).instructions?.file
    if (!file) continue
    const text = texts[agent]?.trim()
    try {
      const at = instructionsAt(agent, home, env)
      file = at.instructions.file
      const outcome = writeBlock({ file, text, ours: previous[file], home: at.home, intended: intended[file], intend })
      if (outcome.held) report.held.push({ path: file, note: NOTES[outcome.held] })
      if (outcome.wrote) report.written.push(file)
      if (outcome.removed) report.removed.push(file)
      if (outcome.next !== undefined) next[file] = outcome.next
      else delete next[file]
      if (!outcome.held) settled?.(file, outcome)
    } catch (error) {
      report.held.push({ path: file, note: `couldn't update it (${error.code ?? error.message})` })
    }
  }
  return next
}

// A previous sync may have used a different agent config directory.
export function removeGlobalInstructions(previous = {}, intended = {}) {
  for (const file of new Set([...Object.keys(previous), ...Object.keys(intended)])) {
    const ours = previous[file]
    if (!ours && !intended[file]) continue
    try {
      writeBlock({ file, ours, text: "", intended: intended[file] })
    } catch (error) {
      if (error.code === "ENOTDIR" && error.syscall === "lstat" && error.path === file) continue
      throw new Error(`Everyplace's instructions are still in ${file}: couldn't update it (${error.code ?? error.message}). Run unpair again.`, { cause: error })
    }
  }
}

function writeBlock({ file, text, ours, home, intended, intend }) {
  if (!text && !ours && !intended) return {}
  if (ours === undefined && !intended && !existsSync(home)) return {}
  const stat = lstatSync(file, { throwIfNoEntry: false })
  // One character per byte, so the user's text goes back as it was in any encoding.
  const current = stat?.isFile() ? readFileSync(file, "latin1") : ""
  const match = current.match(BLOCK)
  const found = match?.[0]
  // A sync lost power after it changed this file and before it recorded the change.
  if (intended !== undefined && intended === (found ? hash(bytes(found)) : null)) ours = intended ?? undefined
  const separator = "\n".repeat(!current || /(?:\r?\n){2}$/.test(current) ? 0 : current.endsWith("\n") ? 1 : 2)
  const saved = found?.split("\n", 1)[0].match(SEPARATOR)?.[1]
  const header = found && !saved ? `${BEGIN} -->` : `${BEGIN} separator=${saved ?? (stat ? separator.length : "new")} -->`
  const block = text ? `${header}\n${Buffer.from(text).toString("latin1")}\n${END}\n` : ""
  // A block that is already the one to write is Everyplace's, after a new pairing too.
  if (found && found === block && (ours === undefined || ours === hash(bytes(found)))) return { next: hash(bytes(found)) }
  // Nothing to remove: this also ends a removed block's opt-out.
  if (!found && !block) return {}
  const held = hold(stat, found, ours)
  if (held) return { held, next: held === "removed" ? null : ours }
  let updated = current + separator + block
  if (match) {
    let before = current.slice(0, match.index)
    const after = current.slice(match.index + found.length)
    if (!block && saved && saved !== "new") {
      const added = "\n".repeat(Number(saved))
      if (added && before.endsWith(added)) {
        before = before.slice(0, -added.length)
        if (before && !before.endsWith("\n") && after && !/^\r?\n/.test(after)) before += "\n"
      }
    }
    if (!block && !saved && !after) before = before.replace(/\n\n$/, "\n")
    updated = before + block + after
  }
  intend?.(file, block ? hash(bytes(block)) : null, ours)
  // Saving the manifest and staging the replacement can take long enough for an edit.
  const checkUnchanged = () => {
    const latest = lstatSync(file, { throwIfNoEntry: false })
    if (stat ? !latest?.isFile() || readFileSync(file, "latin1") !== current : latest)
      throw new Error("file changed during sync")
  }
  if (!updated && (saved === "new" || !saved)) {
    checkUnchanged()
    rmSync(file)
    flushParent(file)
    return { removed: true }
  }
  writeDurableFile(file, bytes(updated), stat ? stat.mode & 0o7777 : undefined, checkUnchanged)
  return { wrote: true, next: block ? hash(bytes(block)) : undefined }
}

const tilde = (home, path) => (path.startsWith(home + "/") ? `~/${relative(home, path)}` : path)

const lineCount = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

/** The memory folders of one agent: each `*` segment expanded to the folders that exist. */
function memoryDirs(pattern) {
  const at = pattern.indexOf("/*/")
  if (at < 0) return existsSync(pattern) ? [{ dir: pattern }] : []
  const parent = pattern.slice(0, at)
  const rest = pattern.slice(at + 3)
  const { stamp, settled } = fileStamp(parent)
  if (stamp === "missing") return []
  const now = realNow()
  const hit = memoryDirsCache.get(pattern)
  if (hit && hit.stamp === stamp && now - hit.at < MEMORY_DIRS_TTL) return hit.dirs
  const entries = readdirSync(parent, { withFileTypes: true })
  const dirs = []
  const names = new Set()
  const incremental = Boolean(hit && now - hit.at < MEMORY_DIRS_TTL)
  const prevWithMemory = incremental ? new Set(hit.dirs.map(entry => entry.project)) : undefined
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    names.add(entry.name)
    if (incremental && hit.names.has(entry.name)) {
      if (prevWithMemory.has(entry.name)) dirs.push({ dir: join(parent, entry.name, rest), project: entry.name })
    } else {
      const dir = join(parent, entry.name, rest)
      try {
        if (!lstatSync(dir, { throwIfNoEntry: false })) continue
      } catch (error) {
        // Keep denied candidates so memoryOf counts them and retries on the next scan.
        if (error.code !== "EACCES" && error.code !== "EPERM") throw error
      }
      dirs.push({ dir, project: entry.name })
    }
  }
  const fullAt = incremental ? hit.at : now
  if (settled) {
    if (memoryDirsCache.size >= MAX_CACHE_ENTRIES) memoryDirsCache.clear()
    memoryDirsCache.set(pattern, { stamp, at: fullAt, dirs, names })
  } else {
    memoryDirsCache.delete(pattern)
  }
  return dirs
}

/**
 * The name of a project's memory without the home folder's path: Claude Code names a folder after
 * the project's path with each character but a letter or digit as `-`.
 */
function projectName(home, folder) {
  const prefix = home.replace(/[^A-Za-z0-9]/g, "-")
  return folder === prefix ? "~" : folder.startsWith(prefix + "-") ? `~/${folder.slice(prefix.length + 1)}` : folder
}

function holdMeta(stat, hasBlock, blockHash, ours) {
  if (stat?.isSymbolicLink()) return "symlink"
  if (stat && !stat.isFile()) return "not-a-file"
  if (ours === null || (ours && !hasBlock)) return "removed"
  if (hasBlock && blockHash !== ours) return "edited"
}

// A size limit can cut through a secret. Screen the whole file before caching any prefix.
function sharedText(text) {
  if (containsSecret(text)) return { withheld: true }
  return { cut: ownPrefix(text, MAX_SHARED), fullLen: text.length }
}

function readSharedCache(file, stat, cache, maxEntries) {
  const { stamp, settled } = stampOf(stat)
  const hit = cache.get(file)
  if (hit && hit.stamp === stamp) return hit
  const entry = { stamp, ...sharedText(readFileSync(file, "utf8")) }
  if (settled) {
    if (cache.size >= maxEntries) cache.clear()
    cache.set(file, entry)
  } else {
    cache.delete(file)
  }
  return entry
}

/**
 * What each agent has on this computer: its global instruction file, why Everyplace leaves it alone
 * if it does (`managed` is `managedBlocks`), and the memory it keeps. Without `share`, only sizes and
 * counts leave: no text, and no project names, since a memory folder is named after a project's
 * path. With `share`, the instruction files and each memory folder's index go too, up to 100 KB in
 * all, except a file that looks like it holds a secret. An agent whose files can't be read reports
 * the error code alone, and one with a locked project memory reports how many beside the rest.
 */
export function agentFiles({ home, env, share = false, managed = {}, memoryTtlMs = 0 }) {
  let budget = MAX_SHARED_TOTAL
  const shareEntry = (readEntry) => {
    if (!budget) return {}
    const { cut, fullLen, withheld } = readEntry()
    if (withheld) return { withheld: true }
    const slice = cut.slice(0, budget)
    if (slice.length < fullLen && containsSecret(slice)) return { withheld: true }
    budget -= slice.length
    return { text: slice, truncated: slice.length < fullLen || undefined }
  }
  return Object.keys(AGENTS).flatMap(agent => {
    const at = locations(agent, home, env)
    try {
      if (!existsSync(at.home)) return []
      return [{ agent, ...instructionsOf(instructionsAt(agent, home, env), home, managed, share && shareEntry), ...memoryOf(at, home, share && shareEntry, memoryTtlMs) }]
    } catch (error) {
      return [{ agent, error: String(error.code ?? "unreadable").slice(0, 40) }]
    }
  })
}

function instructionsOf(at, home, managed, shareEntry) {
  const file = at.instructions?.file
  if (!file) return {}
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile()) {
    const held = holdMeta(stat, false, undefined, managed[file])
    return {
      instructions: {
        path: tilde(home, file),
        exists: !!stat,
        ...(held && { held }),
      },
    }
  }
  const { stamp, settled } = stampOf(stat)
  let info = instructionCache.get(file)
  if (!info || info.stamp !== stamp) {
    const text = readFileSync(file, "utf8")
    const found = text.match(BLOCK)?.[0]
    info = {
      stamp,
      bytes: Buffer.byteLength(text),
      lines: lineCount(text),
      hasBlock: !!found,
      blockHash: found ? hash(found) : undefined,
      shared: shareEntry ? sharedText(text) : undefined,
    }
    if (settled) {
      if (instructionCache.size >= MAX_CACHE_ENTRIES) instructionCache.clear()
      instructionCache.set(file, info)
    } else {
      instructionCache.delete(file)
    }
  }
  const held = holdMeta(stat, info.hasBlock, info.blockHash, managed[file])
  return {
    instructions: {
      path: tilde(home, file),
      exists: true,
      ...(held && { held }),
      bytes: info.bytes,
      lines: info.lines,
      everyplace: info.hasBlock,
      ...(shareEntry && shareEntry(() => {
        info.shared ??= sharedText(readFileSync(file, "utf8"))
        return info.shared
      })),
    },
  }
}

function memoryOf(at, home, shareEntry, memoryTtlMs = 0) {
  const cell = at.memory
  if (!cell) return {}
  const cacheKey = `${home}\0${cell.dirs.join("\0")}\0${cell.index ?? ""}`
  const now = realNow()
  let summary = memoryTtlMs > 0 ? memorySummaryCache.get(cacheKey) : undefined
  if (summary && now - summary.at >= memoryTtlMs) summary = undefined
  let indexEntries
  if (!summary) {
    const folders = cell.dirs.flatMap(memoryDirs)
    let folderCount = 0
    let fileCount = 0
    let bytes = 0
    let code
    let skipped = 0
    indexEntries = []
    for (const { dir, project } of folders) {
      const before = indexEntries.length
      try {
        const dirStat = lstatSync(dir, { bigint: true, throwIfNoEntry: false })
        if (!dirStat) {
          for (const pattern of cell.dirs) memoryDirsCache.delete(pattern)
          emptyMemoryDirsCache.delete(dir)
          continue
        }
        const { stamp, settled } = stampOf(dirStat)
        if (emptyMemoryDirsCache.get(dir) === stamp) {
          folderCount++
          continue
        }
        const entries = readdirSync(dir, { withFileTypes: true })
        let dirBytes = 0
        let dirFiles = 0
        for (const entry of entries) {
          if (!entry.isFile()) continue
          dirFiles++
          const filePath = join(dir, entry.name)
          const fileStat = lstatSync(filePath, { bigint: true })
          dirBytes += Number(fileStat.size)
          if (cell.index && entry.name === cell.index && indexEntries.length < MAX_MEMORY_FILES) {
            indexEntries.push({ project, path: filePath, stat: fileStat })
          }
        }
        if (dirFiles === 0 && settled && dirStat.isDirectory()) {
          if (emptyMemoryDirsCache.size >= MAX_EMPTY_MEMORY_DIRS) emptyMemoryDirsCache.clear()
          emptyMemoryDirsCache.set(dir, stamp)
        } else if (dirFiles > 0) {
          emptyMemoryDirsCache.delete(dir)
        }
        folderCount++
        fileCount += dirFiles
        bytes += dirBytes
      } catch (cause) {
        indexEntries.length = before
        // One locked project says nothing about the others. An agent's only memory folder still fails its report.
        if (project && (cause.code === "EACCES" || cause.code === "EPERM")) {
          skipped++
          code = cause.code
          continue
        }
        // Removing a project's memory folder doesn't change the projects directory's timestamp.
        if (cause.code !== "ENOENT") throw cause
        for (const pattern of cell.dirs) memoryDirsCache.delete(pattern)
        emptyMemoryDirsCache.delete(dir)
        continue
      }
    }
    summary = {
      at: now,
      folders: folderCount,
      files: fileCount,
      bytes,
      skipped,
      code,
      indexFiles: indexEntries.map(({ project, path }) => ({ project, path })),
    }
    if (memorySummaryCache.size >= MAX_CACHE_ENTRIES) memorySummaryCache.clear()
    memorySummaryCache.set(cacheKey, summary)
  } else {
    indexEntries = summary.indexFiles
  }
  const memory = {
    path: cell.dirs.map(dir => tilde(home, dir)).join(", "),
    inInstructions: cell.inInstructions,
    folders: summary.folders,
    files: summary.files,
    bytes: summary.bytes,
    ...(shareEntry && { indexes: [] }),
  }
  let { skipped, code } = summary
  if (shareEntry) {
    for (const { project, path, stat } of indexEntries) {
      if (memory.indexes.length >= MAX_MEMORY_FILES) break
      try {
        const indexStat = stat ?? lstatSync(path, { bigint: true, throwIfNoEntry: false })
        if (!indexStat?.isFile()) continue
        memory.indexes.push({
          project: project && projectName(home, project),
          file: cell.index,
          ...shareEntry(() => readSharedCache(path, indexStat, memoryIndexCache, MAX_MEMORY_CACHE_ENTRIES)),
        })
      } catch (cause) {
        if (!project || (cause.code !== "EACCES" && cause.code !== "EPERM")) throw cause
        skipped++
        code = cause.code
      }
    }
  }
  const item = skipped > 1 ? "items" : summary.skipped ? "folder" : "index"
  const error = skipped && `${skipped} memory ${item} skipped: ${code}`
  return { ...(error && { error }), memory }
}
