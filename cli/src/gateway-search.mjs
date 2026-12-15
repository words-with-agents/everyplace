import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse as parseToml } from "smol-toml"
import { configStamp, fileStamp, publicDocs } from "./connections.mjs"
import { hash, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

const maxAge = 24 * 60 * 60 * 1000
const maxBytes = 256 * 1024

function privateEntry(path) {
  const stat = lstatSync(path)
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Expected a private search index.")
  return stat
}

function revision(data, home, paths, aliases) {
  const stamp = configStamp(home)
  const { mcp_servers: servers } = parseToml(readFileSync(join(home, "config.toml"), "utf8"))
  const scripts = []
  for (const alias of aliases) {
    const server = servers?.[alias]
    if (server?.url === publicDocs && Object.keys(server).length === 1) continue
    const script = server?.args?.[0]
    if (!["node", process.execPath].includes(server?.command) || Object.keys(server).length !== 2
        || !script || !isAbsolute(script) || !lstatSync(script).isFile()) return
    scripts.push(fileStamp(script))
  }
  return hash(JSON.stringify([data, home, paths, stamp, fileStamp(join(data, "config.json")), scripts]))
}

export function preparedSearch(data, home, paths, aliases, prepare) {
  const dir = join(data, "gateway-search")
  const file = join(dir, hash(JSON.stringify([home, paths])) + ".json")
  try {
    if (prepare) mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!privateEntry(dir).isDirectory()) return
    if (prepare) rmSync(file, { force: true })
    const stat = prepare ? null : privateEntry(file)
    if (stat && (!stat.isFile() || stat.size > maxBytes)) return
    const key = revision(data, home, paths, aliases)
    if (!key) return

    function save(entries) {
      if (!prepare && !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return
      if (!privateEntry(dir).isDirectory()) throw new Error("Expected a private search directory.")
      if (key !== revision(data, home, paths, aliases)) throw new Error("Gateway profile changed during discovery.")
      if (!entries) return rmSync(file, { force: true })
      const text = JSON.stringify({ digest: hash(JSON.stringify([key, entries])), entries })
      if (Buffer.byteLength(text) > maxBytes) throw new Error("The search index exceeds 256 KiB.")
      writeFile(file, text)
    }

    if (prepare) return { save }
    const saved = JSON.parse(readFileSync(file, "utf8"))
    if (saved.digest !== hash(JSON.stringify([key, saved.entries])) || !Array.isArray(saved.entries) || saved.entries.length !== paths.length
        || saved.entries.some(({ label, keywords }, i) => label !== paths[i] || typeof keywords !== "string" || containsSecret(keywords))) return
    const age = Date.now() - Math.floor(stat.mtimeMs)
    if (age < 0) return
    return { entries: age < maxAge ? saved.entries : undefined, save }
  } catch {
    if (prepare) throw new Error("Check the gateway profile and permissions on its local search directory.")
  }
}
