#!/usr/bin/env node
// Reads Wispr Flow meetings through `everyplace gateway` for one Codex profile. Read-only, no dependencies.
// Usage: node wispr-meetings.mjs <check|search|transcript> --codex-home <absolute dir> [options]
import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"

export const EXIT = { ok: 0, usage: 2, grant: 3, profile: 4, contract: 5, read: 6, isolation: 7 }
const TRANSCRIPT_FIELDS = ["view_transcript", "char_limit", "offset"]
const usage = `Usage:
  wispr-meetings check --codex-home <dir> [--server wispr] [--expect ready|unavailable]
  wispr-meetings search --codex-home <dir> [--input <json>]
  wispr-meetings transcript --codex-home <dir> --meeting <id> [--char-limit 4000] [--offset 0] [--max-chunks 5]`

class Stop extends Error {
  constructor(code, report) {
    super(report.status)
    this.code = code
    this.report = report
  }
}

// One gateway process per run. Codex reads only the given profile: CODEX_HOME from the caller is dropped.
function openGateway({ bin, home, server, env }) {
  const allow = ["search_meetings", "get_meeting"].flatMap(tool => ["--allow", `${server}.${tool}`])
  const clean = { ...env }
  delete clean.CODEX_HOME
  delete clean.EVERYPLACE_GATEWAY
  const child = spawn(bin, ["gateway", "--codex-home", home, ...allow], { env: clean, stdio: ["pipe", "pipe", "ignore"] })
  child.stdin.on("error", () => {})
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exited = new Promise(resolve => child.on("close", resolve))
  const failed = new Promise(resolve => child.on("error", () => resolve(null)))
  let id = 0
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n")
    const line = await Promise.race([lines.next(), failed, exited.then(() => null)])
    if (!line || line.done) throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The gateway did not start. Check the everyplace CLI and the profile directory." })
    const message = JSON.parse(line.value)
    if (message.error) throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The gateway rejected the request." })
    return message.result
  }
  const tool = (name, args) => request("tools/call", { name, arguments: args })
  return {
    async start() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wispr-meetings", version: "1.0.0" } })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
    },
    async json(name, args) {
      const result = await tool(name, args)
      if (result.isError) return { error: result.content?.[0]?.text ?? "" }
      return { value: JSON.parse(result.content[0].text) }
    },
    call: (path, input) => tool("call", { path, input }),
    async close() {
      child.stdin.end()
      await exited
    },
  }
}

// The schema decides the meeting id field: the one required property that is not a transcript option.
export function transcriptContract(schema) {
  const properties = schema?.properties ?? {}
  const missing = TRANSCRIPT_FIELDS.filter(field => !Object.hasOwn(properties, field))
  const ids = (schema?.required ?? []).filter(field => !TRANSCRIPT_FIELDS.includes(field))
  return { missing, idField: ids.length === 1 && properties[ids[0]] ? ids[0] : null }
}

async function verify(gateway, server) {
  const listed = await gateway.json("search", { query: server + "." })
  if (listed.error !== undefined) throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The profile's Codex servers could not be listed." })
  const paths = new Set(listed.value.map(entry => entry.path))
  const wanted = [`${server}.search_meetings`, `${server}.get_meeting`]
  const missing = wanted.filter(path => !paths.has(path))
  if (missing.length) {
    throw new Stop(EXIT.grant, {
      status: "grant-unavailable", missing,
      reason: "The profile does not expose these reads. The server may be absent, signed out, not marked read-only or not granted.",
    })
  }
  const described = await gateway.json("describe", { path: `${server}.get_meeting` })
  if (described.error !== undefined) throw new Stop(EXIT.grant, { status: "grant-unavailable", missing: [`${server}.get_meeting`] })
  const contract = transcriptContract(described.value.inputSchema)
  if (contract.missing.length || !contract.idField) {
    throw new Stop(EXIT.contract, { status: "contract-changed", missingFields: contract.missing, idField: contract.idField })
  }
  return { paths: wanted, idField: contract.idField }
}

function payload(result) {
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent
  const text = (result.content ?? []).filter(block => block?.type === "text").map(block => block.text).join("\n")
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object") return parsed
  } catch {}
  return text
}

const has = (object, key) => object && typeof object === "object" && Object.hasOwn(object, key)
const pick = (object, keys) => keys.filter(key => has(object, key)).map(key => object[key])[0]
const hint = (data, nested, keys) => keys.some(key => has(data, key)) ? pick(data, keys) : pick(nested, keys)

// Use the server's paging hints when present. Otherwise a full chunk means there may be more.
export function readChunk(result, offset, limit) {
  const data = payload(result)
  const nested = pick(data, ["meeting"])
  const text = typeof data === "string" ? data : pick(data, ["transcript", "text"]) ?? pick(nested, ["transcript", "text"])
  if (typeof text !== "string") return { text: null }
  const next = hint(data, nested, ["next_offset", "nextOffset"])
  const more = hint(data, nested, ["has_more", "hasMore"])
  if (typeof next === "number" || next === null) return { text, nextOffset: next, paging: "server" }
  if (more === false) return { text, nextOffset: null, paging: "server" }
  return { text, nextOffset: text.length >= limit ? offset + text.length : null, paging: "inferred" }
}

function integer(value, name, min) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min) throw new Stop(EXIT.usage, { status: "usage", reason: `--${name} needs an integer of at least ${min}.` })
  return number
}

export async function run(argv, { env = process.env, write = line => process.stdout.write(line + "\n") } = {}) {
  const emit = value => write(JSON.stringify(value))
  let gateway
  try {
    const { values, positionals } = parseArgs({
      args: argv, allowPositionals: true, options: {
        "codex-home": { type: "string" }, server: { type: "string", default: "wispr" }, everyplace: { type: "string", default: "everyplace" },
        expect: { type: "string", default: "ready" }, input: { type: "string", default: "{}" }, meeting: { type: "string" },
        "char-limit": { type: "string", default: "4000" }, offset: { type: "string", default: "0" }, "max-chunks": { type: "string", default: "5" },
      },
    })
    const [command] = positionals
    const home = values["codex-home"]
    if (positionals.length !== 1 || !["check", "search", "transcript"].includes(command) || !home || !isAbsolute(home) ||
        !/^[a-z0-9_-]+$/i.test(values.server) || !["ready", "unavailable"].includes(values.expect)) {
      throw new Stop(EXIT.usage, { status: "usage", reason: usage })
    }
    if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The profile directory does not exist." })
    }
    gateway = openGateway({ bin: values.everyplace, home, server: values.server, env })
    await gateway.start()

    if (command === "check") {
      try {
        const { paths } = await verify(gateway, values.server)
        if (values.expect === "unavailable") throw new Stop(EXIT.isolation, { status: "isolation-broken", paths, reason: "This profile exposes Wispr reads." })
        emit({ status: "ready", paths, reads: 0 })
      } catch (error) {
        if (!(error instanceof Stop) || values.expect !== "unavailable" || error.code !== EXIT.grant) throw error
        emit({ ...error.report, status: "isolated", reads: 0 })
      }
      return EXIT.ok
    }

    const { idField } = await verify(gateway, values.server)
    const read = async (path, input) => {
      const reply = await gateway.call(path, input)
      if (reply.isError) {
        const withheld = /sensitive/i.test(reply.content?.[0]?.text ?? "")
        throw new Stop(EXIT.read, { status: withheld ? "withheld" : "read-failed" })
      }
      return reply
    }

    if (command === "search") {
      let input
      try {
        input = JSON.parse(values.input)
      } catch {}
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Stop(EXIT.usage, { status: "usage", reason: "--input needs a JSON object." })
      emit({ status: "ok", result: payload(await read(`${values.server}.search_meetings`, input)) })
      return EXIT.ok
    }

    if (!values.meeting) throw new Stop(EXIT.usage, { status: "usage", reason: "transcript needs --meeting <id>." })
    const limit = integer(values["char-limit"], "char-limit", 1)
    const max = integer(values["max-chunks"], "max-chunks", 1)
    let offset = integer(values.offset, "offset", 0)
    for (let chunk = 1; chunk <= max; chunk++) {
      const input = { [idField]: values.meeting, view_transcript: true, char_limit: limit, offset }
      const { text, nextOffset, paging } = readChunk(await read(`${values.server}.get_meeting`, input), offset, limit)
      if (text === null) throw new Stop(EXIT.contract, { status: "contract-changed", reason: "No transcript text in the result." })
      emit({ status: "chunk", chunk, offset, nextOffset, paging, text })
      if (nextOffset === null || nextOffset <= offset) return EXIT.ok
      offset = nextOffset
    }
    emit({ status: "more", nextOffset: offset, reason: "Stopped at --max-chunks. Continue with --offset." })
    return EXIT.ok
  } catch (error) {
    if (error instanceof Stop) {
      emit(error.report)
      return error.code
    }
    if (error?.code?.startsWith?.("ERR_PARSE_ARGS")) {
      emit({ status: "usage", reason: usage })
      return EXIT.usage
    }
    throw error
  } finally {
    await gateway?.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await run(process.argv.slice(2))
