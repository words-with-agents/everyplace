import fs from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse as parseToml } from "smol-toml"
import { fileStamp, publicDocs, signInStamp } from "./connections.mjs"
import { hash, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

const maxAge = 24 * 60 * 60 * 1000
const maxBytes = 2 * 1024 * 1024

function privateEntry(path) {
  const stat = fs.lstatSync(path)
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Expected a private search index.")
  return stat
}

function revision(data, home, paths, aliases, approvals) {
  const { identity } = signInStamp(home)
  const { mcp_servers: servers } = parseToml(fs.readFileSync(join(home, "config.toml"), "utf8"), { integersAsBigInt: "asNeeded" })
  const scripts = []
  for (const alias of aliases) {
    const server = servers?.[alias]
    if (server?.url === publicDocs && Object.keys(server).length === 1) continue
    const script = server?.args?.[0]
    if (!["node", process.execPath].includes(server?.command) || Object.keys(server).length !== 2
        || !script || !isAbsolute(script) || !fs.lstatSync(script).isFile()) return
    scripts.push(fileStamp(script))
  }
  return hash(JSON.stringify([data, home, paths, approvals, identity, fileStamp(join(data, "config.json")), scripts]))
}

export function preparedSearch(data, home, paths, aliases, prepare, undeclared = []) {
  const approvals = [...undeclared].sort()
  const dir = join(data, "gateway-search")
  const file = join(dir, hash(JSON.stringify([home, paths, approvals])) + ".json")
  try {
    if (prepare) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!privateEntry(dir).isDirectory()) return
    if (prepare) fs.rmSync(file, { force: true })
    const stat = prepare ? null : privateEntry(file)
    if (stat && (!stat.isFile() || stat.size > maxBytes)) return
    const key = revision(data, home, paths, aliases, approvals)
    if (!key) return

    let lastText
    let savedAt = -Infinity

    function save(entries) {
      if (!prepare && !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return
      const text = entries ? JSON.stringify({ digest: hash(JSON.stringify([key, entries])), entries }) : undefined
      const since = Date.now() - savedAt
      if (!prepare && text !== undefined && text === lastText && since >= 0 && since < maxAge) return
      if (!privateEntry(dir).isDirectory()) throw new Error("Expected a private search directory.")
      if (key !== revision(data, home, paths, aliases, approvals)) throw new Error("Gateway Codex home changed during discovery.")
      if (!entries) {
        lastText = undefined
        savedAt = -Infinity
        return fs.rmSync(file, { force: true })
      }
      if (Buffer.byteLength(text) > maxBytes) throw new Error("The search index exceeds 2 MiB.")
      writeFile(file, text)
      lastText = text
      savedAt = Date.now()
    }

    if (prepare) return { save }
    const raw = fs.readFileSync(file, "utf8")
    const saved = JSON.parse(raw)
    if (saved.digest !== hash(JSON.stringify([key, saved.entries])) || !Array.isArray(saved.entries) || saved.entries.length !== paths.length
        || saved.entries.some((entry, i) => entry.label !== paths[i] || typeof entry.keywords !== "string" || containsSecret(JSON.stringify(entry)))) return
    const mtimeMs = Math.floor(stat.mtimeMs)
    const age = Date.now() - mtimeMs
    if (age < 0) return
    // An index saved before entries carried schemas counts as expired, so the next live search replaces it.
    const fresh = age < maxAge && saved.entries.every(entry => Object.hasOwn(entry, "inputSchema"))
    if (fresh) {
      lastText = raw
      savedAt = mtimeMs
    }
    return { entries: fresh ? saved.entries : undefined, save }
  } catch {
    if (prepare) throw new Error("Check the gateway Codex home and permissions on its local search directory.")
  }
}
