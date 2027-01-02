// `everyplace connections add|login|grant|revoke|grants|requests`: set up a saved connection on this computer.
import { readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { isRecord } from "./files.mjs"
import { parse as parseToml } from "smol-toml"
import { listedRequests, requestsFile } from "./access-requests.mjs"
import { locations } from "./agent-files.mjs"
import { SERVER } from "./connection-state.mjs"
import { checkSeparate, checkWriteGrant, declaredKind, editGrants, gatewayGrants as readGrants, grantRows, grantsFile, isFollowable, isToolPath } from "./gateway-grants.mjs"

const USAGE = "Run everyplace connections add <name> [--as <key>] [--client-id <id> [--client-secret-file <file>] | --client-from <key>], login <key> [--access metadata|read] [--write <tool>]... [--scopes <a,b>], grant|revoke <key> (<tool>... | --reads | '*'), grant <key>.<tool> --write --match ('<json>' | any) [--destructive], revoke <key>.<tool> --write, grants [import -- <gateway flags>], or requests [--clear]."

export const codexHome = (env, cwd = process.cwd()) => locations("codex", env.HOME || homedir(), env, cwd).home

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
    return parseToml(text, { integersAsBigInt: "asNeeded" }).mcp_servers ?? {}
  } catch {
    throw new Error("config.toml in the Codex home is not valid TOML. Fix it and try again.")
  }
}

/** The tools a signed-in server lists, by name, or undefined when it is not connected or signed in. */
async function listedTools(key, env) {
  const { withCodexMcp } = await import("./connections.mjs")
  const live = await withCodexMcp(env, process.cwd(), servers => servers.find(server => server.name === key), { waitFor: key })
  if (live?.runtimeStatus === "connected" && live.authStatus !== "notLoggedIn") return live.tools ?? {}
}

/** The tools a signed-in server declares as reads. One that declares nothing has to be granted by name. */
async function readTools(key, env) {
  const tools = await listedTools(key, env)
  if (!tools) throw new Error(`Cannot list the tools of ${key}. Sign in with everyplace connections login ${key}.`)
  const reads = Object.values(tools)
    .filter(tool => declaredKind(tool) === "read")
    .map(tool => `${key}.${tool.name}`)
    .filter(isToolPath)
  if (!reads.length) throw new Error(`${key} lists no read-only tools.`)
  return reads
}

/** Refuses named tools the server declares as writes, and returns those it declares nothing about, or undefined when it cannot be asked. */
async function undeclaredReads(key, names, env) {
  let tools
  try {
    tools = await listedTools(key, env)
  } catch {
    // A grant by name does not need the server, and the gateway checks the tool again before it serves it.
  }
  if (!tools) return
  const listed = names.filter(name => tools[name]?.name === name)
  const write = listed.find(name => declaredKind(tools[name]) === "write")
  if (write) throw new Error(`The server says ${key}.${write} can change data, so it cannot be granted as a read. Nothing was granted.`)
  return {
    undeclared: listed.filter(name => !declaredKind(tools[name])).map(name => `${key}.${name}`),
    missing: names.filter(name => tools[name]?.name !== name),
  }
}

async function changeGrants(command, args, { file, env, log }) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    reads: { type: "boolean" }, write: { type: "boolean" }, ...command === "grant" && { match: { type: "string" }, destructive: { type: "boolean" } },
  } })
  const [target, ...tools] = positionals
  if (values.write) {
    if (!isToolPath(target) || tools.length || values.reads || (command === "grant") !== (values.match !== undefined)) throw new Error(USAGE)
    if (command === "revoke") {
      await editGrants(file, grants => {
        if (!(target in grants.writes)) throw new Error(`${target} has no write grant.`)
        delete grants.writes[target]
      })
    } else {
      let match
      try {
        match = values.match === "any" ? "any" : JSON.parse(values.match)
      } catch {
        throw new Error("--match must be a JSON object or any.")
      }
      const key = target.slice(0, target.indexOf("."))
      const endpoint = codexServers(codexHome(env))[key]?.url
      if (!endpoint) throw new Error(`${key} is not registered on this computer. Run everyplace connections add first.`)
      const grant = { endpoint, match, ...values.destructive && { destructive: true } }
      checkWriteGrant(grant)
      await editGrants(file, grants => {
        grants.writes[target] = grant
        checkSeparate(grants)
      })
    }
    log(`${command === "grant" ? "Granted" : "Revoked"} the write ${target}.`)
    return 0
  }
  if (!SERVER.test(target ?? "") || values.reads === Boolean(tools.length) || values.match !== undefined || values.destructive) throw new Error(USAGE)
  const all = tools.includes("*")
  const paths = tools.filter(tool => tool !== "*").map(tool => `${target}.${tool}`)
  if (!paths.every(isToolPath) || !isToolPath(`${target}.all`)) throw new Error(USAGE)
  let checked = { undeclared: [], missing: [] }
  if (command === "grant") {
    const servers = all ? codexServers(codexHome(env)) : {}
    const address = Object.hasOwn(servers, target) ? servers[target].url : undefined
    if (all && !isFollowable(target, address)) throw new Error(`${target} needs an HTTPS address in this Codex home before '*' can follow it. Run everyplace connections add first, or name its tools.`)
    if (paths.length) checked = await undeclaredReads(target, tools.filter(tool => tool !== "*"), env)
    const reads = values.reads ? await readTools(target, env) : paths
    await editGrants(file, grants => {
      grants.reads.push(...reads)
      grants.undeclared.push(...checked?.undeclared ?? [])
      if (all) grants.follow[target] = address
      checkSeparate(grants)
    })
  } else {
    await editGrants(file, grants => {
      const held = [...grants.reads, ...grants.prompts]
      const follows = Object.hasOwn(grants.follow, target)
      const missing = all && !follows ? `${target}.*` : paths.find(path => !held.includes(path))
      if (missing) throw new Error(`${missing} has no read grant. Nothing was revoked.`)
      const covered = follows && !all ? paths.filter(path => grants.reads.includes(path)) : []
      if (covered.length)
        throw new Error(`${target}.* still covers ${covered.join(", ")}. Revoke it first with everyplace connections revoke ${target} '*'. Nothing was revoked.`)
      if (values.reads && !follows && !held.some(path => path.startsWith(target + "."))) throw new Error(`${target} has no read grants.`)
      const keep = path => values.reads ? !path.startsWith(target + ".") : !paths.includes(path)
      grants.reads = grants.reads.filter(keep)
      grants.prompts = grants.prompts.filter(keep)
      if (all || values.reads) delete grants.follow[target]
    })
  }
  log(`${command === "grant" ? "Granted" : "Revoked"} ${values.reads ? `the reads of ${target}` : tools.map(tool => `${target}.${tool}`).join(", ")}.`)
  for (const path of checked?.undeclared ?? []) log(`The server does not say whether ${path} only reads.`)
  for (const name of checked?.missing ?? []) log(`The server did not list ${target}.${name}. If the gateway does not serve it, grant it again when listed.`)
  if (!checked) log(`The server could not say whether that only reads. If the gateway does not serve it, connect ${target} and grant it again.`)
  return 0
}

/** Logs one line per grant and returns how many there are. */
function listGrants(grants, log) {
  const rows = grantRows(grants)
  for (const [kind, path, match, destructive] of rows) log([kind, path, ...match ? [JSON.stringify(match)] : [], ...destructive ? ["destructive"] : []].join(" "))
  return rows.length
}

/** Converts the grant flags of a gateway command line into the grants file, keeping what it already holds. */
async function importGrants(args, { file, log }) {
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
  await editGrants(file, grants => {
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

async function add(args, { where, env, input, output, log }) {
  if (args.some(arg => /^--client-secret(=|$)/.test(arg)))
    throw new Error("Never pass the client secret as an argument. Use --client-secret-file <file> or answer the hidden prompt.")
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    as: { type: "string" }, "client-id": { type: "string" }, "client-secret-file": { type: "string" }, "client-from": { type: "string" },
  } })
  if (positionals.length !== 1) throw new Error(USAGE)
  const { addConnection } = await import("./connection-setup.mjs")
  return addConnection({
    name: positionals[0], as: values.as, clientId: values["client-id"], clientSecretFile: values["client-secret-file"], clientFrom: values["client-from"],
  }, { store: where.store, home: codexHome(env), input, output, log })
}

async function login(args, { env, input, output, log }) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    access: { type: "string" }, write: { type: "string", multiple: true }, scopes: { type: "string" },
  } })
  const [key] = positionals
  if (positionals.length !== 1 || !SERVER.test(key)) throw new Error(USAGE)
  const home = codexHome(env)
  const server = codexServers(home)[key]
  const url = server?.url
  if (typeof url !== "string") throw new Error(`${key} is not registered in this Codex home. Run everyplace connections add first.`)
  const { signIn } = await import("./connection-oauth.mjs")
  await signIn(key, server, { access: values.access, writes: values.write, scopes: values.scopes }, { home, env, input, output })
  log(`Signed in to ${key}. Grant its reads with everyplace connections grant ${key} --reads.`)
  return 0
}

export async function connectionCommand(argv, { where, env, input, output, log }) {
  const [command, ...args] = argv
  const file = grantsFile(where.data)
  if (command === "grants" && !args.length) {
    if (!listGrants(readGrants(file), log)) log("No grants yet. Grant reads with everyplace connections grant <key> --reads.")
    return 0
  }
  if (command === "requests" && !args.length) {
    const { shown, hidden } = listedRequests(requestsFile(where.data))
    for (const { at, path, reason } of shown) log(reason === undefined ? `${at} ${path}` : `${at} ${path}  Written by an agent: ${JSON.stringify(reason)}`)
    if (hidden) log(`${hidden} more requests are not shown. Clear them with everyplace connections requests --clear.`)
    if (!shown.length) log("No access requests. Gateways started with --access-requests record them.")
    return 0
  }
  if (!["add", "login", "grant", "revoke", "grants", "requests"].includes(command)) throw new Error(USAGE)
  if (env.EVERYPLACE_GATEWAY) throw new Error("Set up connections outside the gateway, in your own terminal.")
  if (command === "add") return add(args, { where, env, input, output, log })
  if (command === "login") return login(args, { env, input, output, log })
  if (command === "grants") {
    if (args[0] !== "import") throw new Error(USAGE)
    return importGrants(args.slice(1), { file, log })
  }
  if (command === "requests") {
    if (args.length !== 1 || args[0] !== "--clear") throw new Error(USAGE)
    rmSync(requestsFile(where.data), { force: true })
    log("Cleared the access requests.")
    return 0
  }
  return changeGrants(command, args, { file, env, log })
}
