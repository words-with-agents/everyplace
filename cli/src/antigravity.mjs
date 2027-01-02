import { lstatSync, mkdirSync, rmSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { parseArgs } from "node:util"
import { decideEntry, editConfigFile, lockFile, readConfigFile, valueAt } from "skillrc/io"
import { locations } from "./agent-files.mjs"
import { hash, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

export const antigravityFile = home => locations("antigravity", home).mcp.files[0]

function request(argv) {
  const split = argv.indexOf("--")
  const { values, positionals } = parseArgs({
    args: split < 0 ? argv : argv.slice(0, split),
    allowPositionals: true,
    options: { name: { type: "string" }, "dry-run": { type: "boolean" } },
  })
  const { name, "dry-run": dryRun = false } = values
  const [action] = positionals
  if (positionals.length !== 1 || !["add", "remove"].includes(action) || !name || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || containsSecret(name)) {
    throw new Error("Run everyplace antigravity add or remove with --name <server>.")
  }
  if (action === "remove") {
    if (split >= 0) throw new Error("Remove takes only a server name and optional --dry-run.")
    return { name, dryRun }
  }
  const [command, ...args] = split < 0 ? [] : argv.slice(split + 1)
  if (!command || !isAbsolute(command)) throw new Error("Supply -- followed by an absolute command path and its arguments.")
  if ([command, ...args].some(s => containsSecret(s) || /[\r\n\0]|^--?(?:api[-_]?key|token|password|secret|authorization)(=|$)/i.test(s))) {
    throw new Error("Use a local command without credentials or control characters.")
  }
  return { name, dryRun, desired: { command, ...(args.length && { args }), disabled: false } }
}

export function antigravity(argv, { home, data }, log) {
  const { name, dryRun, desired } = request(argv)
  const file = antigravityFile(home)
  const receipt = join(data, "antigravity", hash(JSON.stringify([file, name])) + ".json")
  for (const path of [join(home, ".gemini"), dirname(file), file, dirname(receipt), receipt]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (path === file || path === receipt ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error("Expected plain Antigravity files and directories. Check for links.")
    }
  }

  if (!desired && !lstatSync(file, { throwIfNoEntry: false }) && !lstatSync(receipt, { throwIfNoEntry: false })) {
    log("No Antigravity changes.")
    return 0
  }

  // Keep the configuration and the ownership record under the same lock.
  const release = dryRun ? undefined : lockFile(file, Infinity)
  if (!dryRun && !release) throw new Error("Antigravity configuration is locked. Try again later.")
  try {
    const { root: record, error } = readConfigFile(receipt)
    if (error || (record && (record.key !== name || record.file !== file))) throw new Error("Invalid Antigravity ownership record.")
    const path = ["mcpServers", name]
    let decision
    const result = editConfigFile({ program: "everyplace" }, file, root => {
      decision = decideEntry({ file, key: name, current: valueAt(root, path), record, desired })
      switch (decision.action) {
        case "write":
        case "re-add":
          if (!dryRun) mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 })
          return [{ path, value: desired }]
        case "prune":
          return [{ path }]
        case "none":
        case "forget":
        case "keep":
          return []
        default:
          throw new Error("Antigravity already has a server with this name. Existing or edited servers are kept.")
      }
    }, { create: true, dryRun, lock: false })
    if (result.error || result.skipped) throw new Error(result.error || result.skipped)
    if (!dryRun) {
      if (result.changed && desired) writeFile(receipt, JSON.stringify(decision.record) + "\n")
      if (!desired && record) rmSync(receipt)
    }
    const change = desired ? "add" : "remove"
    const verb = dryRun ? `Would ${change}` : desired ? "Added" : "Removed"
    log(result.changed ? `${verb} Antigravity server ${name}.` : "No Antigravity changes.")
    return 0
  } finally {
    release?.()
  }
}
