/**
 * Claude Code's native streaming CLI protocol. Credentials and MCP headers
 * stay in the launch environment and the initialize request, off argv.
 */
import { claudeWindows } from "./usage-limits.js"
import type { HarnessMcpServer } from "./index.js"
import { claudeEvents } from "./claude-events.js"
import { attachments, configure, inspectError, launchProcess, object, string, type Driver, type InspectOptions, type OpenOptions } from "./shared.js"

const STREAM_DELTA_PREFIX = Buffer.from('{"type":"stream_event","event":{"type":"content_block_delta",')
const DELTA_TYPE_MARKER = Buffer.from('"delta":{"type":"')
const TEXT_DELTA_SUFFIX = Buffer.from('text_delta",')
const INPUT_JSON_DELTA_SUFFIX = Buffer.from('input_json_delta",')
const SIGNATURE_DELTA_SUFFIX = Buffer.from('signature_delta",')
const PREFIX_SCAN_LIMIT = 128

function matchesAt(buf: Buffer, offset: number, needle: Uint8Array): boolean {
  for (let i = 0; i < needle.length; i++) {
    if (buf[offset + i] !== needle[i]) return false
  }
  return true
}

function isIgnoredStreamDelta(buf: Buffer, start: number, end: number): boolean {
  const len = end - start
  if (len <= STREAM_DELTA_PREFIX.length || buf[end - 1] !== 0x7d) return false
  if (!matchesAt(buf, start, STREAM_DELTA_PREFIX)) return false
  const searchStart = start + STREAM_DELTA_PREFIX.length
  const prefixEnd = end < start + PREFIX_SCAN_LIMIT ? end : start + PREFIX_SCAN_LIMIT
  const limit = prefixEnd - DELTA_TYPE_MARKER.length
  let typeStart = -1
  for (let i = searchStart; i <= limit; i++) {
    if (buf[i] === 0x22 && buf[i + 1] === 0x64 && matchesAt(buf, i, DELTA_TYPE_MARKER)) {
      typeStart = i + DELTA_TYPE_MARKER.length
      break
    }
  }
  if (typeStart === -1 || typeStart >= prefixEnd) return false
  const first = buf[typeStart]
  const suffix = first === 0x74 ? TEXT_DELTA_SUFFIX
    : first === 0x69 ? INPUT_JSON_DELTA_SUFFIX
      : first === 0x73 ? SIGNATURE_DELTA_SUFFIX
        : undefined
  if (!suffix || typeStart + suffix.length > prefixEnd) return false
  return matchesAt(buf, typeStart, suffix)
}

class MissingConversation extends Error {}

function connect(options: InspectOptions, args: string[], cwd?: string) {
  const command = options.command ?? string(options.settings.binaryPath) ?? "claude"
  const process = launchProcess(options, command, [
    ...options.args ?? [], "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
    "--permission-prompt-tool", "stdio", "--include-partial-messages", "--await-initialize", ...args,
  ], cwd)
  const { child } = process
  const requests = new Map<string, PromiseWithResolvers<Record<string, unknown>>>()
  let active: ReturnType<typeof claudeEvents> | undefined
  let failure: Error | undefined
  function fail(error: Error) {
    if (failure) return
    failure = error
    for (const pending of requests.values()) pending.reject(error)
    active?.queue.fail(error)
  }
  void process.spawned.catch(fail)
  const pending: Buffer[] = []
  function processLine(buf: Buffer, start: number, end: number) {
    if (failure) return
    if (end > start && buf[end - 1] === 0x0d) end--
    if (active && active.steers.size === 0 && isIgnoredStreamDelta(buf, start, end)) return
    try {
      const frame = object(JSON.parse(buf.toString("utf8", start, end)))
      if (!active && frame.type === "result" && frame.is_error !== false && Array.isArray(frame.errors)) {
        const message = frame.errors.join("\n")
        return fail(message.startsWith("No conversation found with session ID:") ? new MissingConversation(message) : new Error(message))
      }
      if (frame.type !== "control_response") return active?.receive(frame)
      const result = object(frame.response)
      const request = requests.get(String(result.request_id))
      if (result.subtype === "error") request?.reject(new Error(String(result.error)))
      else request?.resolve(object(result.response))
    }
    catch (error) {
      fail(error instanceof Error ? error : new Error("Invalid Claude frame"))
    }
  }
  child.stdout.on("error", fail)
  child.stdout.on("data", (raw: Buffer | string) => {
    if (failure) return
    const chunk = typeof raw === "string" ? Buffer.from(raw) : raw
    let offset = 0
    if (pending.length > 0) {
      const nl = chunk.indexOf(0x0a)
      if (nl === -1) {
        pending.push(chunk)
        return
      }
      if (nl > 0) pending.push(chunk.subarray(0, nl))
      const line = pending.length === 1 ? pending[0]! : Buffer.concat(pending)
      pending.length = 0
      processLine(line, 0, line.length)
      offset = nl + 1
    }
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset)
      if (nl === -1) {
        pending.push(offset === 0 ? chunk : chunk.subarray(offset))
        return
      }
      processLine(chunk, offset, nl)
      offset = nl + 1
    }
  })
  child.stdout.on("end", () => {
    if (pending.length > 0) {
      const line = pending.length === 1 ? pending[0]! : Buffer.concat(pending)
      pending.length = 0
      processLine(line, 0, line.length)
    }
  })
  child.stdout.on("close", () => fail(new Error("Claude Code disconnected")))
  function send(frame: object) {
    options.signal?.throwIfAborted()
    if (failure) throw failure
    child.stdin.write(JSON.stringify(frame) + "\n")
  }
  async function control(request: object) {
    await process.spawned
    const id = crypto.randomUUID()
    const result = Promise.withResolvers<Record<string, unknown>>()
    requests.set(id, result)
    const timer = setTimeout(() => result.reject(new Error("Claude request timed out")), 30_000)
    try {
      send({ type: "control_request", request_id: id, request })
      return await result.promise
    }
    finally {
      clearTimeout(timer)
      requests.delete(id)
    }
  }
  return {
    control, close: process.close,
    start(sessionId: string, content: object[], unattended: boolean, mcp?: HarnessMcpServer) {
      if (active && !active.queue.done) throw new Error("A Claude turn is already running")
      const turn = active = claudeEvents(send, unattended, mcp)
      const { id, events, respond } = turn.queue
      const user = { type: "user", session_id: sessionId, parent_tool_use_id: null }
      send({ ...user, uuid: id, message: { role: "user", content } })
      return {
        id, events, respond,
        async steer(text: string) {
          if (!turn.active) return "unavailable" as const
          const uuid = crypto.randomUUID()
          send({ ...user, uuid, priority: "next", message: { role: "user", content: [{ type: "text", text }] } })
          turn.steers.add(uuid)
          return "accepted" as const
        },
        async interrupt() {
          if (!turn.active) return
          turn.interrupt()
          await control({ subtype: "interrupt", cancel_queued: true })
        },
      }
    },
  }
}

function permissionArgs(options: OpenOptions) {
  const mode = options.runtimeMode === "full-access" ? "bypassPermissions"
    : options.runtimeMode === "auto-accept-edits" ? "acceptEdits"
      : options.approvalPolicy === "never" ? "dontAsk" : "default"
  return ["--permission-mode", mode, ...mode === "bypassPermissions" ? ["--allow-dangerously-skip-permissions"] : []]
}

function modelCatalog(value: unknown) {
  if (!Array.isArray(value) || !value.length) return
  const models = []
  for (const entry of value) {
    const model = object(entry)
    const alias = string(model.value)
    const slug = string(model.resolvedModel) ?? (alias?.startsWith("claude-") ? alias : undefined)
    if (!slug) return
    models.push({ slug, aliases: alias && alias !== slug ? [alias] : [] })
  }
  return models
}

export const nativeClaudeCode: Driver = {
  async inspect(options) {
    const cli = connect(options, ["--no-session-persistence"])
    try {
      const init = await cli.control({ subtype: "initialize" })
      const usage = await cli.control({ subtype: "get_usage", skip_behaviors: true }).catch(() => undefined)
      options.signal?.throwIfAborted()
      const checkedAt = new Date().toISOString()
      const windows = claudeWindows(usage)
      const credentials = options.environment.ANTHROPIC_API_KEY || options.environment.ANTHROPIC_AUTH_TOKEN || options.environment.CLAUDE_CODE_OAUTH_TOKEN
      const authenticated = credentials || usage?.subscription_type || Object.keys(object(init.account)).length
      return {
        enabled: true, installed: true, status: "ready", checkedAt,
        auth: { status: authenticated ? "authenticated" : "unknown" },
        usageLimits: { checkedAt, windows, unavailable: windows.length ? undefined : { reason: usage ? "unsupported" : "probeFailed" } },
        models: modelCatalog(init.models),
      }
    }
    catch (error) { return inspectError(error, options.signal) }
    finally { await cli.close() }
  },
  async open(options) {
    const { cwd, threadId, cursor } = options
    const model = options.model ?? "claude-sonnet-5-5"
    let sessionId = string(cursor) ?? crypto.randomUUID()
    const launch = () => connect(options, [
      ...permissionArgs(options), "--model", model, ...options.skillRoots?.flatMap(path => ["--add-dir", path]) ?? [],
      sessionId === cursor ? "--resume" : "--session-id", sessionId,
    ], cwd)
    let cli = launch()
    const files = attachments()
    const close = async () => { await Promise.all([cli.close(), files.close()]) }
    options.onConnect({ close })
    try {
      const mcp = await options.mcp?.()
      const server = mcp?.name ?? "tools"
      const mcpServers = mcp && { [server]: { type: "http", url: mcp.endpoint, headers: { Authorization: mcp.authorizationHeader } } }
      const initialize = () => cli.control({ subtype: "initialize", mcpServers })
      const init = await initialize().catch(async error => {
        if (!(error instanceof MissingConversation) || sessionId !== cursor) throw error
        await cli.close()
        sessionId = crypto.randomUUID()
        cli = launch()
        return initialize()
      })
      if (mcp && init.mcp_servers_applied === false) throw new Error("Claude rejected the MCP configuration")
      const actual = string(init.session_id) ?? sessionId
      return {
        id: threadId, cwd, cursor: actual, resumed: cursor === actual, model, close,
        capabilities: { steer: true }, attachmentsDirectory: await files.path,
        async start({ text, attachments }) {
          const images = await files.images(attachments)
          return cli.start(actual, [
            ...images.map(({ data, mimeType }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data } })),
            { type: "text", text },
          ], options.approvalPolicy === "never", mcp)
        },
      }
    }
    catch (error) {
      await close()
      throw error
    }
  },
}

export const claudeCode = configure(nativeClaudeCode)
