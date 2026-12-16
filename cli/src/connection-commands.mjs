// `everyplace connections grant|revoke|grants`: set up a saved connection on this computer.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { isRecord } from "skillrc/io"
import { parse as parseToml } from "smol-toml"
import { checkSeparate, checkWriteGrant, editGrants, gatewayGrants as readGrants, grantRows, grantsFile, isToolPath } from "./gateway-grants.mjs"

const USAGE = "Run everyplace connections grant|revoke <key> (<tool>... | --reads), grant <key>.<tool> --write --match '<json>', revoke <key>.<tool> --write, or grants [import -- <gateway flags>]."
const SERVER = /^[A-Za-z0-9_-]+$/

export const codexHome = env => env.CODEX_HOME || join(env.HOME || homedir(), ".codex")

/** `mcp_servers` from the Codex home's config.toml, or none when it has no file. */
export function codexServers(home) {
  let text
  try {
    text = readFileSync(join(home, "config.toml"), "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return {}
    throw error
  }
  return serversIn(text)
}

/** `mcp_servers` from config.toml text. The parser's message quotes the file, which may hold a client secret. */
export function serversIn(text) {
  try {
    return parseToml(text).mcp_servers ?? {}
  } catch {
    throw new Error("config.toml in the Codex home is not valid TOML. Fix it and try again.")
  }
}

/** The read-only tools a signed-in server lists, by the same rule the gateway serves reads. */
async function readTools(key, env) {
  const { withCodexMcp } = await import("./connections.mjs")
  const live = await withCodexMcp(env, process.cwd(), servers => servers.find(server => server.name === key), { waitFor: key })
  if (live?.runtimeStatus !== "connected" || live.authStatus === "notLoggedIn")
    throw new Error(`Cannot list the tools of ${key}. Sign in with everyplace connections login ${key}.`)
  const reads = Object.values(live.tools ?? {})
    .filter(tool => tool.annotations?.readOnlyHint === true && !tool.annotations.destructiveHint)
    .map(tool => `${key}.${tool.name}`)
    .filter(isToolPath)
  if (!reads.length) throw new Error(`${key} lists no read-only tools.`)
  return reads
}

async function changeGrants(command, args, { file, env, log }) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    reads: { type: "boolean" }, write: { type: "boolean" }, ...command === "grant" && { match: { type: "string" } },
  } })
  const [target, ...tools] = positionals
  if (values.write) {
    if (!isToolPath(target) || tools.length || values.reads || (command === "grant") !== (values.match !== undefined)) throw new Error(USAGE)
    if (command === "revoke") {
      editGrants(file, grants => {
        if (!(target in grants.writes)) throw new Error(`${target} has no write grant.`)
        delete grants.writes[target]
      })
    } else {
      let match
      try {
        match = JSON.parse(values.match)
      } catch {
        throw new Error("--match must be a JSON object.")
      }
      const key = target.slice(0, target.indexOf("."))
      const endpoint = codexServers(codexHome(env))[key]?.url
      if (!endpoint) throw new Error(`${key} is not registered on this computer. Run everyplace connections add first.`)
      const grant = { endpoint, match }
      checkWriteGrant(grant)
      editGrants(file, grants => {
        grants.writes[target] = grant
        checkSeparate(grants)
      })
    }
    log(`${command === "grant" ? "Granted" : "Revoked"} the write ${target}.`)
    return 0
  }
  if (!SERVER.test(target ?? "") || values.reads === Boolean(tools.length) || values.match !== undefined) throw new Error(USAGE)
  const paths = tools.map(tool => `${target}.${tool}`)
  if (!paths.every(isToolPath)) throw new Error(USAGE)
  if (command === "grant") {
    const reads = values.reads ? await readTools(target, env) : paths
    editGrants(file, grants => {
      grants.reads.push(...reads)
      checkSeparate(grants)
    })
  } else {
    editGrants(file, grants => {
      const held = [...grants.reads, ...grants.prompts]
      const missing = paths.find(path => !held.includes(path))
      if (missing) throw new Error(`${missing} has no read grant. Nothing was revoked.`)
      if (values.reads && !held.some(path => path.startsWith(target + "."))) throw new Error(`${target} has no read grants.`)
      const keep = path => values.reads ? !path.startsWith(target + ".") : !paths.includes(path)
      grants.reads = grants.reads.filter(keep)
      grants.prompts = grants.prompts.filter(keep)
    })
  }
  log(`${command === "grant" ? "Granted" : "Revoked"} ${values.reads ? `the reads of ${target}` : paths.join(", ")}.`)
  return 0
}

/** Logs one line per grant and returns how many there are. */
function listGrants(grants, log) {
  const rows = grantRows(grants)
  for (const [kind, path, match] of rows) log(match ? `${kind} ${path} ${JSON.stringify(match)}` : `${kind} ${path}`)
  return rows.length
}

/** Converts the grant flags of a gateway command line into the grants file, keeping what it already holds. */
function importGrants(args, { file, log }) {
  if (args[0] !== "--") throw new Error(USAGE)
  const { values } = parseArgs({ args: args.slice(1), strict: false, allowPositionals: true, options: {
    allow: { type: "string", multiple: true }, prompt: { type: "string", multiple: true }, "writes-from": { type: "string" },
  } })
  const reads = values.allow ?? []
  const prompts = values.prompt ?? []
  if (![...reads, ...prompts].every(isToolPath)) throw new Error("Each --allow and --prompt needs a <server>.<tool> path.")
  let writes = {}
  if (values["writes-from"] !== undefined) {
    try {
      writes = JSON.parse(readFileSync(resolve(values["writes-from"]), "utf8"))
    } catch {
      throw new Error("Cannot read the write grants as JSON.")
    }
    if (!isRecord(writes) || !Object.keys(writes).every(isToolPath)) throw new Error("The write grants must map <server>.<tool> paths to grants.")
    Object.values(writes).forEach(checkWriteGrant)
  }
  editGrants(file, grants => {
    const changed = Object.keys(writes).find(path => path in grants.writes && !isDeepStrictEqual(grants.writes[path], writes[path]))
    if (changed) throw new Error(`${changed} already has another write grant. Revoke it first. Nothing was imported.`)
    grants.reads.push(...reads)
    grants.prompts.push(...prompts)
    Object.assign(grants.writes, writes)
    checkSeparate(grants)
  })
  log(`Imported ${reads.length} reads, ${prompts.length} prompts and ${Object.keys(writes).length} writes:`)
  listGrants(readGrants(file), log)
  return 0
}

export async function connectionCommand(argv, { where, env, log }) {
  const [command, ...args] = argv
  const file = grantsFile(where.data)
  if (command === "grants" && !args.length) {
    if (!listGrants(readGrants(file), log)) log("No grants yet. Grant reads with everyplace connections grant <key> --reads.")
    return 0
  }
  if (!["grant", "revoke", "grants"].includes(command)) throw new Error(USAGE)
  if (env.EVERYPLACE_GATEWAY) throw new Error("Change grants outside the gateway, in your own terminal.")
  if (command === "grants") {
    if (args[0] !== "import") throw new Error(USAGE)
    return importGrants(args.slice(1), { file, log })
  }
  return changeGrants(command, args, { file, env, log })
}
