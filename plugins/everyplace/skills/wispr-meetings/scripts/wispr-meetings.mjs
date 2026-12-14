#!/usr/bin/env node
// Reads Wispr Flow meetings through `everyplace gateway` for one Codex profile. Read-only, no dependencies.
// Usage: node wispr-meetings.mjs <check|search|transcript> --codex-home <absolute dir> [options]
import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"

export const EXIT = { ok: 0, usage: 2, grant: 3, profile: 4, contract: 5, read: 6, isolation: 7 }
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

export function transcriptContract(schema) {
  const fields = schema?.properties
  const range = fields?.view_transcript
  const missing = []
  if (fields?.meeting_id?.type !== "string" || schema.required?.length !== 1 || schema.required[0] !== "meeting_id") missing.push("meeting_id")
  for (const key of ["start_char", "char_limit"]) {
    if (range?.type !== "object" || range.properties?.[key]?.type !== "integer") missing.push(`view_transcript.${key}`)
  }
  return { missing }
}

async function verify(gateway, server, expectUnavailable) {
  const listed = await gateway.json("search", { query: server + "." })
  if (listed.error !== undefined) throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The profile's Codex servers could not be listed." })
  const paths = listed.value.map(entry => entry.path)
  if (expectUnavailable) {
    if (paths.length) throw new Stop(EXIT.isolation, { status: "isolation-broken", paths, reason: "This profile exposes Wispr reads." })
    return { status: "isolated", reads: 0 }
  }
  const missing = [`${server}.search_meetings`, `${server}.get_meeting`].filter(path => !paths.includes(path))
  if (missing.length) {
    throw new Stop(EXIT.grant, {
      status: "grant-unavailable", missing,
      reason: "The profile does not expose these reads. The server may be absent, signed out, not marked read-only or not granted.",
    })
  }
  const described = await gateway.json("describe", { path: `${server}.get_meeting` })
  if (described.error !== undefined) throw new Stop(EXIT.grant, { status: "grant-unavailable", missing: [`${server}.get_meeting`] })
  const contract = transcriptContract(described.value.inputSchema)
  if (contract.missing.length) throw new Stop(EXIT.contract, { status: "contract-changed", missingFields: contract.missing })
  return { status: "ready", paths, reads: 0 }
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

export function readChunk(result) {
  const transcript = payload(result)?.transcript
  if (typeof transcript !== "string") return null
  const body = transcript.replace(/\n<<<END TRANSCRIPT>>>$/, "")
  const marker = /\n\n\(\.\.\.truncated, \d+ chars? remaining; continue with view_transcript\.start_char=(\d+)\.\.\.\)$/.exec(body)
  return marker ? { text: body.slice(0, marker.index), nextOffset: Number(marker[1]) } : { text: body, nextOffset: null }
}

function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `between ${min} and ${max}`
    throw new Stop(EXIT.usage, { status: "usage", reason: `--${name} needs an integer ${range}.` })
  }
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
    const limit = command === "transcript" ? integer(values["char-limit"], "char-limit", 1, 40000) : undefined
    if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Stop(EXIT.profile, { status: "profile-unavailable", reason: "The profile directory does not exist." })
    }
    gateway = openGateway({ bin: values.everyplace, home, server: values.server, env })
    await gateway.start()

    const check = await verify(gateway, values.server, command === "check" && values.expect === "unavailable")
    if (command === "check") {
      emit(check)
      return EXIT.ok
    }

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
    const max = integer(values["max-chunks"], "max-chunks", 1)
    let offset = integer(values.offset, "offset", 0)
    for (let chunk = 1; chunk <= max; chunk++) {
      const input = { meeting_id: values.meeting, view_transcript: { start_char: offset, char_limit: limit } }
      const page = readChunk(await read(`${values.server}.get_meeting`, input))
      if (!page || (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset))) {
        throw new Stop(EXIT.contract, { status: "contract-changed", reason: "Missing transcript or invalid continuation offset." })
      }
      const { text, nextOffset } = page
      emit({ status: "chunk", chunk, offset, nextOffset, text })
      if (nextOffset === null) return EXIT.ok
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

if (import.meta.main) process.exitCode = await run(process.argv.slice(2))
