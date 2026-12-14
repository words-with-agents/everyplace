#!/usr/bin/env node
// Checks one Codex profile's direct GitHub MCP registration through `everyplace gateway` with two read grants:
// who is signed in, and whether one chosen repository is visible to that identity. Never writes and never retries.
// Tool contracts: github/github-mcp-server@0395fa5ce3c0bf2c2cfd7be17ce562f2ac2565f1, pkg/github/__toolsnaps__.
// Usage: CODEX_HOME=<absolute profile> node check.mjs <server> <expected login> <owner/repo>

import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

export const READONLY_URL = "https://api.githubcopilot.com/mcp/readonly"
export const TOOLS = ["get_me", "search_repositories"]
const TIMEOUT = 150_000
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/

const fail = (outcome, reason) => ({ ok: false, outcome, reason })
const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value)
const same = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase()

export const repoQuery = repo => ({ query: `repo:${repo} fork:true`, perPage: 1, minimal_output: true })

function checkArgs(server, login, repo) {
  const [owner, name, ...rest] = typeof repo === "string" ? repo.split("/") : []
  return typeof server === "string" && /^[A-Za-z0-9_-]+$/.test(server) && typeof login === "string" && LOGIN.test(login)
    && LOGIN.test(owner ?? "") && REPO_NAME.test(name ?? "") && name !== "." && name !== ".." && !rest.length
}

function checkRegistration(rows, server) {
  const matches = Array.isArray(rows) ? rows.filter(row => row?.name === server) : []
  const [row] = matches
  if (matches.length !== 1 || row.enabled !== true || row.transport?.type !== "streamable_http"
      || row.transport.url?.replace(/\/$/, "") !== READONLY_URL) {
    return fail("registration", `Expected one enabled registration named ${server} at ${READONLY_URL}.`)
  }
  if (!["o_auth", "bearer_token"].includes(row.auth_status)) {
    return fail("auth_missing", "The profile has no GitHub sign-in or token for this registration.")
  }
}

// One JSON document from a tool result: structured content first, else a single text block.
function document(result) {
  if (!isObject(result) || result.isError) return null
  if (isObject(result.structuredContent) || Array.isArray(result.structuredContent)) return result.structuredContent
  const blocks = Array.isArray(result.content) ? result.content : []
  if (blocks.length !== 1 || blocks[0]?.type !== "text" || typeof blocks[0].text !== "string") return null
  try { return JSON.parse(blocks[0].text) } catch { return null }
}

// The gateway returns only these messages on failure. It withholds GitHub's own error, so
// a rejected credential, a rate limit and an outage look the same here.
function gatewayFailure(result, step) {
  const text = result?.content?.[0]?.text ?? ""
  if (text.startsWith("Stopped before returning potentially sensitive")) return fail("withheld", `The gateway withheld the ${step} result.`)
  if (text.startsWith("Tool unavailable")) return fail("connection_unavailable", `The ${step} tool disappeared between calls.`)
  if (step === "repo") {
    return fail("repo_failed", "The gateway hid the failure. Check the repository name and whether the credential can see it. A rejected credential, a rate limit or an outage can also cause this error.")
  }
  if (/^Read \d+ failed/.test(text)) {
    return fail(`${step}_failed`, `GitHub returned an error for ${step}. The gateway hides the cause: a rejected or expired credential, a rate limit or an outage.`)
  }
  return fail("gateway_failed", "The gateway could not run the read. Check Codex and the selected profile.")
}

async function verify({ server, login, repo }, gateway) {
  const listed = document(await gateway.call("search", {}))
  if (!Array.isArray(listed)) return fail("gateway_failed", "The gateway did not list its granted tools.")
  const paths = listed.map(row => row?.path)
  const granted = TOOLS.map(tool => `${server}.${tool}`)
  if (paths.some(path => !granted.includes(path))) return fail("grant_widened", "The gateway offered a tool outside the two grants.")
  const missing = granted.filter(path => !paths.includes(path))
  if (missing.length === granted.length) {
    return fail("connection_unavailable", "Neither tool is available: the server is not connected, not signed in, or offers neither read.")
  }
  if (missing.length) return fail("tool_absent", `The connected server does not offer ${missing.join(", ")} as a read-only tool.`)

  const me = await gateway.call("call", { path: `${server}.get_me`, input: {} })
  if (me?.isError) return gatewayFailure(me, "identity")
  const identity = document(me)
  if (typeof identity?.login !== "string" || !identity.login) return fail("unexpected_result", "GitHub did not return a login.")
  if (!same(identity.login, login)) return fail("wrong_identity", `The profile is not signed in as ${login}. Nothing else was read.`)

  // Same runtime: the repository read only counts if the identity still matches right after it.
  const batch = await gateway.call("execute", { calls: [
    { path: `${server}.search_repositories`, input: repoQuery(repo) },
    { path: `${server}.get_me`, input: {} },
  ] })
  if (batch?.isError) {
    const text = batch.content?.[0]?.text ?? ""
    return gatewayFailure(batch, text.startsWith("Read 2") ? "identity" : "repo")
  }
  const [found, again] = document(batch) ?? []
  const rechecked = document(again)
  if (typeof rechecked?.login !== "string" || !rechecked.login) return fail("unexpected_result", "GitHub did not confirm the login after the search.")
  if (!same(rechecked.login, login)) return fail("wrong_identity", "The signed-in account changed during the check. The repository result was discarded.")
  const result = document(found)
  if (!isObject(result) || result.incomplete_results !== false || !Number.isSafeInteger(result.total_count)
      || result.total_count < 0 || !Array.isArray(result.items ?? []) || (result.total_count > 0 && !result.items?.length)) {
    return fail("unexpected_result", "GitHub returned an unrecognized repository search result.")
  }
  const matches = (result.items ?? []).filter(item => same(item?.full_name, repo))
  if (result.total_count === 0 || !matches.length) {
    return fail("repo_not_visible", `${repo} is not visible to ${login}: it does not exist, this credential cannot read it, or GitHub has not indexed it yet.`)
  }
  const [item] = matches
  if (typeof item.private !== "boolean" || typeof item.archived !== "boolean" || typeof item.fork !== "boolean"
      || (item.visibility != null && !["public", "private", "internal"].includes(item.visibility))) {
    return fail("unexpected_result", "GitHub returned invalid repository metadata.")
  }
  return {
    ok: true, server, login, repo: item.full_name,
    visibility: item.visibility ?? (item.private ? "private" : "public"), archived: item.archived === true, fork: item.fork === true,
    grants: granted,
  }
}

export async function checkGithubAccess([server, login, repo, ...extra], { env, list = listRegistrations, connect = connectGateway }) {
  if (extra.length || !checkArgs(server, login, repo)) return fail("invalid_input", "Run check.mjs <server> <expected login> <owner/repo>.")
  if (!isAbsolute(env.CODEX_HOME ?? "")) return fail("invalid_input", "Set CODEX_HOME to the absolute path of the selected Codex profile.")
  let rows
  try { rows = await list(env) } catch { return fail("registration", "Could not list the profile's MCP servers. Check Codex and CODEX_HOME.") }
  const refused = checkRegistration(rows, server)
  if (refused) return refused
  let gateway
  try {
    gateway = await connect(env, TOOLS.map(tool => `${server}.${tool}`))
    return await verify({ server, login, repo }, gateway)
  } catch {
    return fail("gateway_failed", "The gateway could not run the check. Check that everyplace is installed and the profile works.")
  } finally {
    await gateway?.close()
  }
}

async function listRegistrations(env) {
  const { stdout } = await promisify(execFile)("codex", ["mcp", "list", "--json"], { env: { ...env, EVERYPLACE_GATEWAY: "1" }, cwd: env.CODEX_HOME, timeout: 15_000 })
  return JSON.parse(stdout)
}

// A minimal MCP stdio client for the gateway this script starts with exactly the given grants.
export async function connectGateway(env, allowed) {
  const child = spawn("everyplace", ["gateway", "--codex-home", env.CODEX_HOME, ...allowed.flatMap(path => ["--allow", path])], {
    env, stdio: ["pipe", "pipe", "ignore"], timeout: TIMEOUT, killSignal: "SIGKILL",
  })
  await once(child, "spawn")
  const exited = once(child, "exit")
  child.stdin.on("error", () => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n")
    while (true) {
      const line = await lines.next()
      if (line.done) throw new Error("The gateway closed")
      const message = JSON.parse(line.value)
      if (message.id !== id) continue
      if (message.error) throw new Error("The gateway rejected the request")
      return message.result
    }
  }
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "github-access", version: "1.0.0" } })
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
  return {
    call: (name, args) => request("tools/call", { name, arguments: args }),
    close: async () => {
      child.stdin.end()
      if (child.exitCode === null) await exited
    },
  }
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const result = await checkGithubAccess(process.argv.slice(2), { env: process.env })
  console.log(JSON.stringify(result))
  process.exitCode = result.ok ? 0 : 1
}
