// Each agent's global instruction file and its memory, at the paths @loadsheet/harnesses/locations
// names. The workspace's instructions go into a marked block of the instruction file; the user's own
// text around it is never touched. Memory is only read.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join, relative } from "node:path"
import { agentLocations } from "@loadsheet/harnesses/locations"
import { hash, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

/** The agents whose global instruction file and memory Everyplace knows, by their `skills` id. */
export const AGENTS = ["claude-code", "codex", "gemini-cli", "antigravity-cli"]

const BEGIN = "<!-- everyplace:begin (edit in Everyplace; text outside this block is yours) -->"
const END = "<!-- everyplace:end -->"
const BLOCK = /<!-- everyplace:begin[^\n]*-->\n[\s\S]*?<!-- everyplace:end -->\n?/
/** The most of one file a computer shares: what a session loads of Claude Code's MEMORY.md. */
const MAX_SHARED = 25 * 1024
const MAX_MEMORY_FILES = 20

const locations = (agent, home, env = {}) => agentLocations(agent, { home, env, cwd: home })

/**
 * Writes `text` as Everyplace's block in the instruction file of every agent whose config folder
 * exists, or removes the block when `text` is empty. A block someone edited, a file that is a link
 * and a file that is not a regular file are left alone and reported as kept. `previous` maps each
 * file to the hash of the block Everyplace last wrote; the returned map is the next one.
 */
export function writeGlobalInstructions({ text, home, env, previous = {}, report }) {
  const next = {}
  const block = text.trim() ? `${BEGIN}\n${text.trim()}\n${END}\n` : ""
  for (const agent of AGENTS) {
    const at = locations(agent, home, env)
    const file = at.instructions?.file
    if (!file) continue
    const ours = previous[file]
    if (!block && !ours) continue
    if (!existsSync(at.home) && !ours) continue
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) {
      report.kept.push(file)
      if (ours) next[file] = ours
      continue
    }
    const current = stat ? readFileSync(file, "utf8") : ""
    const found = current.match(BLOCK)?.[0]
    if (found && hash(found) === hash(block)) {
      next[file] = hash(block)
      continue
    }
    if (!found && !block) continue
    // The block changed here, or someone removed one Everyplace wrote: theirs to keep.
    if ((found && hash(found) !== ours) || (!found && ours && stat)) {
      report.kept.push(file)
      if (ours) next[file] = ours
      continue
    }
    const updated = found
      ? current.replace(found, block)
      : block && (current ? `${current.replace(/\n*$/, "\n\n")}${block}` : block)
    if (updated.trim()) {
      writeFile(file, updated, stat ? stat.mode & 0o7777 : undefined)
      report.written.push(file)
    } else {
      rmSync(file)
      report.removed.push(file)
    }
    if (block) next[file] = hash(block)
  }
  return next
}

const tilde = (home, path) => (path.startsWith(home + "/") ? `~/${relative(home, path)}` : path)

/** The text a computer shares of a file: none when it looks like it holds a secret. */
function shared(text) {
  const cut = text.length > MAX_SHARED ? text.slice(0, MAX_SHARED) : text
  return containsSecret(cut) ? { withheld: true } : { text: cut, truncated: cut.length < text.length || undefined }
}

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
 * What each agent has on this computer: its global instruction file, and the memory it keeps.
 * Without `share`, only sizes and counts leave: no text, and no project names, since a memory
 * folder is named after a project's path. With `share`, the instruction files and each memory
 * folder's index go too, except a file that looks like it holds a secret.
 */
export function agentFiles({ home, env, share = false }) {
  return AGENTS.flatMap(agent => {
    const at = locations(agent, home, env)
    if (!existsSync(at.home)) return []
    const file = at.instructions?.file
    const text = file && lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : null
    const instructions = file && {
      path: tilde(home, file),
      exists: text !== null,
      ...(text !== null && {
        bytes: Buffer.byteLength(text),
        lines: lineCount(text),
        everyplace: BLOCK.test(text),
        ...(share && shared(text)),
      }),
    }
    const cell = at.memory
    const folders = cell ? cell.dirs.flatMap(memoryDirs) : []
    const memory = cell && {
      path: cell.dirs.map(dir => tilde(home, dir)).join(", "),
      inInstructions: cell.inInstructions,
      folders: folders.length,
      files: 0,
      bytes: 0,
      ...(share && { indexes: [] }),
    }
    for (const { dir, project } of folders) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        memory.files++
        memory.bytes += lstatSync(join(dir, entry.name)).size
      }
      const index = cell.index && join(dir, cell.index)
      if (share && index && memory.indexes.length < MAX_MEMORY_FILES && lstatSync(index, { throwIfNoEntry: false })?.isFile()) {
        memory.indexes.push({ project: project && projectName(home, project), file: cell.index, ...shared(readFileSync(index, "utf8")) })
      }
    }
    return [{ agent, ...(instructions && { instructions }), ...(memory && { memory }) }]
  })
}
