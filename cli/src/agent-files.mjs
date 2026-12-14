// Each agent's global instruction file and its memory, at the paths @loadsheet/harnesses/locations
// names. The workspace's instructions go into a marked block of the instruction file; the user's own
// text around it is never touched. Memory is only read. Nothing here fails a sync: an agent whose
// file can't be written, or that the user took back, is reported and left alone.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join, relative } from "node:path"
import { agentLocations } from "@loadsheet/harnesses/locations"
import { hash, manifestFile, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

/** Everyplace's agent ids (app/utils/agents.ts) and the loadsheet id of each. */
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

export const locations = (agent, home, env = {}) => agentLocations(AGENTS[agent], { home, env, cwd: home })

/** The block Everyplace wrote in each file, by hash; `null` where the user removed it. */
export function managedBlocks(store) {
  const file = manifestFile(store)
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).global ?? {} : {}
}

/** Why Everyplace leaves an agent's instruction file alone, or nothing when it may write it. */
function hold(stat, found, ours) {
  if (stat?.isSymbolicLink()) return "symlink"
  if (stat && !stat.isFile()) return "not-a-file"
  if (ours === null || (ours && !found)) return "removed"
  if (found && hash(found) !== ours) return "edited"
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
 * goes to `report.held` and never makes the sync a conflict.
 */
export function writeGlobalInstructions({ texts, home, env, previous = {}, report }) {
  const next = {}
  for (const agent of Object.keys(AGENTS)) {
    const at = locations(agent, home, env)
    const file = at.instructions?.file
    if (!file) continue
    const text = texts[agent]?.trim()
    const ours = previous[file]
    try {
      const outcome = writeBlock({ file, text, ours, home: at.home })
      if (outcome.held) report.held.push({ path: file, note: NOTES[outcome.held] })
      if (outcome.wrote) report.written.push(file)
      if (outcome.removed) report.removed.push(file)
      if (outcome.next !== undefined) next[file] = outcome.next
    } catch (error) {
      report.held.push({ path: file, note: `couldn't update it (${error.code ?? error.message})` })
      if (ours !== undefined) next[file] = ours
    }
  }
  return next
}

function writeBlock({ file, text, ours, home }) {
  if (!text && !ours) return {}
  if (!existsSync(home) && ours === undefined) return {}
  const stat = lstatSync(file, { throwIfNoEntry: false })
  const current = stat?.isFile() ? readFileSync(file, "utf8") : ""
  const match = current.match(BLOCK)
  const found = match?.[0]
  const separator = "\n".repeat(!current || /(?:\r?\n){2}$/.test(current) ? 0 : current.endsWith("\n") ? 1 : 2)
  const saved = found?.split("\n", 1)[0].match(SEPARATOR)?.[1]
  const header = found && !saved ? `${BEGIN} -->` : `${BEGIN} separator=${saved ?? (stat ? separator.length : "new")} -->`
  const block = text ? `${header}\n${text}\n${END}\n` : ""
  // A block that is already the one to write is Everyplace's, after a new pairing too.
  if (found && found === block && (ours === undefined || ours === hash(found))) return { next: hash(found) }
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
  if (!updated && (saved === "new" || !saved)) {
    rmSync(file)
    return { removed: true }
  }
  writeFile(file, updated, stat ? stat.mode & 0o7777 : undefined)
  return { wrote: true, next: block ? hash(block) : undefined }
}

const tilde = (home, path) => (path.startsWith(home + "/") ? `~/${relative(home, path)}` : path)

const lineCount = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

/** The memory folders of one agent: each `*` segment expanded to the folders that exist. */
function memoryDirs(pattern) {
  const at = pattern.indexOf("/*/")
  if (at < 0) return existsSync(pattern) ? [{ dir: pattern }] : []
  const parent = pattern.slice(0, at)
  const rest = pattern.slice(at + 3)
  if (!existsSync(parent)) return []
  return readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(parent, entry.name, rest)))
    .map(entry => ({ dir: join(parent, entry.name, rest), project: entry.name }))
}

/**
 * The name of a project's memory without the home folder's path: Claude Code names a folder after
 * the project's path with each character but a letter or digit as `-`.
 */
function projectName(home, folder) {
  const prefix = home.replace(/[^A-Za-z0-9]/g, "-")
  return folder === prefix ? "~" : folder.startsWith(prefix + "-") ? `~/${folder.slice(prefix.length + 1)}` : folder
}

/**
 * What each agent has on this computer: its global instruction file, why Everyplace leaves it alone
 * if it does (`managed` is `managedBlocks`), and the memory it keeps. Without `share`, only sizes and
 * counts leave: no text, and no project names, since a memory folder is named after a project's
 * path. With `share`, the instruction files and each memory folder's index go too, up to 100 KB in
 * all, except a file that looks like it holds a secret. An agent whose files can't be read reports
 * the error code alone.
 */
export function agentFiles({ home, env, share = false, managed = {} }) {
  let budget = MAX_SHARED_TOTAL
  const shared = (text) => {
    if (!budget) return {}
    const cut = text.slice(0, Math.min(MAX_SHARED, budget))
    if (containsSecret(cut)) return { withheld: true }
    budget -= cut.length
    return { text: cut, truncated: cut.length < text.length || undefined }
  }
  return Object.keys(AGENTS).flatMap(agent => {
    const at = locations(agent, home, env)
    try {
      if (!existsSync(at.home)) return []
      return [{ agent, ...instructionsOf(at, home, managed, share && shared), ...memoryOf(at, home, share && shared) }]
    } catch (error) {
      return [{ agent, error: String(error.code ?? "unreadable").slice(0, 40) }]
    }
  })
}

function instructionsOf(at, home, managed, shared) {
  const file = at.instructions?.file
  if (!file) return {}
  const stat = lstatSync(file, { throwIfNoEntry: false })
  const text = stat?.isFile() ? readFileSync(file, "utf8") : null
  const found = text?.match(BLOCK)?.[0]
  const held = hold(stat, found, managed[file])
  return {
    instructions: {
      path: tilde(home, file),
      exists: !!stat,
      ...(held && { held }),
      ...(text !== null && {
        bytes: Buffer.byteLength(text),
        lines: lineCount(text),
        everyplace: !!found,
        ...(shared && shared(text)),
      }),
    },
  }
}

function memoryOf(at, home, shared) {
  const cell = at.memory
  if (!cell) return {}
  const folders = cell.dirs.flatMap(memoryDirs)
  const memory = {
    path: cell.dirs.map(dir => tilde(home, dir)).join(", "),
    inInstructions: cell.inInstructions,
    folders: folders.length,
    files: 0,
    bytes: 0,
    ...(shared && { indexes: [] }),
  }
  for (const { dir, project } of folders) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      memory.files++
      memory.bytes += lstatSync(join(dir, entry.name)).size
    }
    const index = cell.index && join(dir, cell.index)
    if (shared && index && memory.indexes.length < MAX_MEMORY_FILES && lstatSync(index, { throwIfNoEntry: false })?.isFile()) {
      memory.indexes.push({ project: project && projectName(home, project), file: cell.index, ...shared(readFileSync(index, "utf8")) })
    }
  }
  return { memory }
}
