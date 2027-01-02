import { stat, writeFile } from "node:fs/promises"
import { createServer, type ServerResponse } from "node:http"
import { join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { collect } from "./fixtures/events.js"
import { opencode } from "../src/opencode.js"
import type { Server } from "../src/opencode-server.js"
import { frames, openCodeTurn } from "../src/opencode-turn.js"

async function fixture(v2: boolean) {
  const calls: { path: string, method?: string, body: unknown, connection?: string, port?: number, authorization?: string, directory: string | null }[] = []
  const prefix = v2 ? "/api" : ""
  const id = "ses_existing"
  const session = prefix + "/session/" + id
  const prompt = session + (v2 ? "/prompt" : "/prompt_async")
  const replies = new Map<string, unknown>([
    ["/api/info", v2 ? { version: "2.2.6", pid: 123 } : undefined],
    ["/global/health", { version: "1.19.6", healthy: true }],
    ["/provider", { connected: ["local"], all: [{ id: "local", models: { mock: {} } }] }],
    ["/api/model", { data: [{ providerID: "local", id: "mock" }] }],
    [prefix + "/session", v2 ? { data: { id } } : { id }],
    [session, v2 ? { data: { id, location: { directory: process.cwd() } } } : { id }],
  ])
  let stream: ServerResponse
  function send(type: string, data: object) {
    const message = JSON.stringify({ type, [v2 ? "data" : "properties"]: data })
    stream.write("event: message\r\ndata: " + message.slice(0, 5))
    stream.write(message.slice(5) + "\r\n\r\n")
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost")
    const path = url.pathname
    let body = ""
    for await (const chunk of req) body += chunk
    calls.push({
      path, method: req.method, body: body && JSON.parse(body), authorization: req.headers.authorization,
      directory: url.searchParams.get("directory"), connection: req.headers.connection, port: req.socket.remotePort,
    })
    if (path === prefix + "/event") {
      stream = res
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      return send("server.connected", {})
    }
    if (path === prompt) {
      if (!stream) return res.writeHead(409).end()
      if (body.includes("fail")) return res.writeHead(500).end()
      if (body.includes("hello")) {
        send(v2 ? "session.execution.succeeded" : "session.idle", { sessionID: "ses_other" })
        if (v2) {
          send("session.tool.input.started", { sessionID: id, id: "tool", name: "shell" })
          send("session.tool.called", { sessionID: id, id: "tool", input: { command: "pwd" } })
        }
        else {
          send("message.updated", { info: { sessionID: id, id: "user", role: "user" } })
          send("message.part.updated", { part: { sessionID: id, messageID: "user", id: "u", type: "text", text: "hello" } })
          send("message.part.updated", { part: { sessionID: id, id: "tool", tool: "shell", type: "tool", state: { status: "running", input: { command: "pwd" } } } })
        }
        send("permission.asked", { sessionID: id, id: "per_1", [v2 ? "action" : "permission"]: "shell" })
      }
    }
    if (path.endsWith("permission/per_1/reply")) {
      if (v2) {
        send("session.tool.success", { sessionID: id, id: "tool", content: [{ type: "text", text: "ok" }] })
        send("form.created", { form: { sessionID: id, id: "f", fields: [{ key: "place", type: "string", label: "Where?" }] } })
      }
      else {
        send("message.part.updated", { part: { sessionID: id, id: "tool", tool: "shell", type: "tool", state: { status: "completed", output: "ok" } } })
        send("question.asked", { sessionID: id, id: "q", questions: [{ header: "Place", question: "Where?" }] })
      }
    }
    if (path.endsWith("form/f/reply") || path === "/question/q/reply") {
      const tokens = { input: 5, output: 4, reasoning: 1, cache: { read: 3, write: 2 } }
      if (v2) {
        const part = { sessionID: id, assistantMessageID: "msg_1", ordinal: 1 }
        send("session.reasoning.delta", { ...part, delta: "thinking" })
        send("session.text.delta", { ...part, delta: "Yes" })
        send("session.text.ended", { ...part, text: "Yes!" })
        send("session.step.ended", { ...part, tokens })
        send("session.execution.succeeded", { sessionID: id })
      }
      else {
        const part = { sessionID: id, messageID: "msg_1", id: "p", type: "text" }
        send("message.part.updated", { part: { ...part, id: "r", type: "reasoning", text: "thinking" } })
        send("message.part.updated", { part: { ...part, text: "" } })
        send("message.part.delta", { sessionID: id, messageID: "msg_1", partID: "p", field: "text", delta: "Yes" })
        send("message.part.updated", { part: { ...part, text: "Yes!" } })
        send("message.updated", { info: { sessionID: id, id: "msg_1", role: "assistant", time: { completed: 1 }, tokens } })
        send("session.idle", { sessionID: id })
      }
    }
    if (path === "/api/info" && !v2) return res.writeHead(200, { "Content-Type": "text/html" }).end("<html>")
    if (path.endsWith("/missing")) return res.writeHead(404).end()
    if (!replies.has(path)) return res.writeHead(204).end()
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(replies.get(path)))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing server port")
  const serverUrl = "http://127.0.0.1:" + address.port
  const mcp = vi.fn(async () => ({ name: "bridge", endpoint: "http://localhost/tools", authorizationHeader: "Bearer fixture" }))
  const options = { model: "local/mock", settings: { serverUrl, serverPassword: "fixture" }, environment: { OPENCODE_SERVER_PASSWORD: "local" }, mcp }
  return { calls, id, session, prompt, options, agent: opencode(options) }
}

test("isolates the HTML version probe from OpenCode 1 health checks on reopen", async () => {
  const { agent, calls } = await fixture(false)
  const session = await agent.open()
  await session.close()
  calls.length = 0
  const resumed = await agent.open(session.cursor)
  onTestFinished(() => resumed.close())
  expect(resumed.resumed).toBe(true)
  expect(calls[0]).toMatchObject({ path: "/api/info", connection: "close" })
  expect(calls[1].path).toBe("/global/health")
  expect(calls[1].port).not.toBe(calls[0].port)
  expect(calls.slice(1).some(call => call.connection === "close")).toBe(false)
})

test.each([false, true])("handles events before prompt admission, steering, requests and usage (v2=%s)", async v2 => {
  const { calls, id, session, prompt, options, agent } = await fixture(v2)
  expect(await agent.inspect()).toMatchObject({ status: "ready", models: [{ slug: "local/mock" }] })
  const opened = await agent.open("missing")
  onTestFinished(() => opened.close())
  expect(opened).toMatchObject({ cursor: id, resumed: false, capabilities: { steer: v2 } })
  expect(options.mcp).not.toHaveBeenCalled()
  await writeFile(join(opened.attachmentsDirectory, "a.png"), "image")
  const turn = await opened.start({ text: "hello", attachments: [{ id: "a", type: "image", name: "name.png", mimeType: "image/png", sizeBytes: 5 }] })
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") {
      expect(await turn.steer("correction")).toBe(v2 ? "accepted" : "unsupported")
      await turn.respond(event.id, { approved: true })
    }
    if (event.type === "input") await turn.respond(event.id, { answers: { [v2 ? "place" : "question-0-place"]: ["here"] } })
  }
  expect(events).toMatchObject([
    { type: "tool-start", name: "shell", input: { command: "pwd" } }, { type: "approval" }, { type: "decision", approved: true },
    { type: "tool-end", name: "shell" }, { type: "input" }, { type: "answered" }, { type: "reasoning", text: "thinking" },
    { type: "usage", tokens: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3, cacheCreationTokens: 2 } },
    { type: "text", phase: "final", text: "Yes!" }, { type: "terminal", outcome: "completed" },
  ])
  expect(await turn.steer("late")).toBe("unavailable")
  const uri = "data:image/png;base64,aW1hZ2U="
  expect(calls.filter(call => call.path === prompt).map(call => call.body)).toMatchObject(v2
    ? [{ files: [{ uri, name: "name.png" }] }, { text: "correction", delivery: "steer" }]
    : [{ model: { providerID: "local", modelID: "mock" }, parts: [{ text: "hello" }, { url: uri }] }])
  expect(calls.find(call => call.path.endsWith("permission/per_1/reply"))?.body).toEqual(v2 ? { decision: "once" } : { reply: "once" })
  expect(calls.at(-1)?.body).toEqual(v2 ? { answer: { place: "here" } } : { answers: [["here"]] })
  await opened.close()
  await expect(stat(opened.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
  const resumed = await agent.open(id)
  onTestFinished(() => resumed.close())
  expect(resumed.resumed).toBe(true)
  expect(calls).toContainEqual(expect.objectContaining({ path: session, method: "PATCH" }))
  const pending = await resumed.start({ text: "wait" })
  await pending.interrupt()
  expect(await collect(pending.events)).toMatchObject([{ type: "terminal", outcome: "aborted" }])
  expect(calls.at(-1)?.path).toBe(session + (v2 ? "/interrupt" : "/abort"))
  expect(calls.every(call => call.authorization === "Basic " + Buffer.from("opencode:fixture").toString("base64"))).toBe(true)
})

test.each([false, true])("launches a private server with MCP, custom argv and a private password (v2=%s)", async v2 => {
  const { calls, options, prompt } = await fixture(v2)
  const script = `
    if (process.env.MARK !== "fixture" || process.argv[1] !== "prefix" || process.argv[2] !== "serve") process.exit(1)
    if (!process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD !== process.env.OPENCODE_PASSWORD) process.exit(1)
    console.log("opencode server listening on " + process.env.URL)
    process.stdin.resume()
  `
  const opened = await opencode({
    ...options, settings: {}, command: process.execPath, args: ["-e", script, "prefix"],
    environment: { MARK: "fixture", URL: options.settings.serverUrl, OPENCODE_SERVER_PASSWORD: "private" },
  }).open()
  onTestFinished(() => opened.close())
  const mcp = calls.find(call => call.path === (v2 ? "/api/experimental/mcp/bridge" : "/mcp"))
  expect(mcp?.body).toMatchObject({ config: { url: "http://localhost/tools", headers: { Authorization: "Bearer fixture" } } })
  expect(mcp?.authorization).toBe("Basic " + Buffer.from("opencode:private").toString("base64"))
  await expect(opened.start({ text: "fail" })).rejects.toThrow("500")
  expect(calls.filter(call => call.path === prompt)).toHaveLength(1)
})

async function collectFrames(chunks: Uint8Array[]) {
  const received: Record<string, unknown>[] = []
  async function* source() {
    for (const chunk of chunks) yield chunk
  }
  await expect((async () => {
    for await (const frame of frames(source(), "")) received.push(frame)
  })()).rejects.toThrow("OpenCode event stream disconnected")
  return received
}

test("parses SSE frames across CRLF, LF, mixed and split chunk boundaries", async () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  const payload = [
    ": keepalive\n\n",
    "event: message\r\nda",
    "ta: {\"id\":1}\r",
    "\n\r",
    "\n",
    "data: {\"id\":2}\n\n",
    "data: {\r\n",
    "data: \"id\":3,\"text\":\"héllo 🚀\"}\r\n\n",
    "data:\n\n",
    "data: {\"id\":4}\n\r\n",
  ]
  expect(await collectFrames(payload.map(encode))).toEqual([
    { id: 1 },
    { id: 2 },
    { id: 3, text: "héllo 🚀" },
    { id: 4 },
  ])

  const bytes = encode("event: msg\r\ndata: {\"split\":\"byte-by-byte\",\"emoji\":\"✨\"}\r\n\r\ndata: {\"n\":2}\n\n")
  const singleBytes = Array.from(bytes, byte => new Uint8Array([byte]))
  expect(await collectFrames(singleBytes)).toEqual([
    { split: "byte-by-byte", emoji: "✨" },
    { n: 2 },
  ])

  const bigValue = "a".repeat(64 * 1024)
  const bigEvent = encode(`data: {"blob":"${bigValue}"}\r\n\r\n`)
  const pieces: Uint8Array[] = []
  for (let i = 0; i < bigEvent.length; i += 257) pieces.push(bigEvent.subarray(i, i + 257))
  expect(await collectFrames(pieces)).toEqual([{ blob: bigValue }])
})

function mockOpenCodeStream(v2: boolean, events: { type: string, payload: Record<string, unknown> }[], session = "s1") {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const { type, payload } of events) {
        const line = `data: ${JSON.stringify({ type, [v2 ? "data" : "properties"]: payload })}\n\n`
        controller.enqueue(encoder.encode(line))
      }
      controller.close()
    },
  })
  const api: Server = {
    close: async () => {},
    v2,
    external: undefined,
    prefix: v2 ? "/api" : "",
    async json() { return {} },
    async subscribe() { return stream },
  }
  return openCodeTurn(api, session, undefined, "hi", [], true)
}

test.each([false, true])("preserves OpenCode reasoning delta and snapshot semantics (v2=%s)", async v2 => {
  const feed = v2
    ? [
        { type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, delta: "step " } },
        { type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, delta: "" } },
        { type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, delta: "one" } },
        { type: "session.reasoning.ended", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, text: "step one" } },
        { type: "session.reasoning.ended", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, text: "step one!" } },
        { type: "session.reasoning.ended", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, text: "short" } },
        { type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, delta: "er" } },
        { type: "session.text.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 1, delta: "done" } },
        { type: "session.execution.succeeded", payload: { sessionID: "s1" } },
      ]
    : [
        { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "" } } },
        { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", field: "text", delta: "step " } },
        { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", field: "text", delta: "" } },
        { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", field: "text", delta: "one" } },
        { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "step one" } } },
        { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "step one!" } } },
        { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "short" } } },
        { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", field: "text", delta: "er" } },
        { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "t1", type: "text", text: "" } } },
        { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "t1", field: "text", delta: "done" } },
        { type: "session.idle", payload: { sessionID: "s1" } },
      ]
  const turn = mockOpenCodeStream(v2, feed)
  await turn.ready
  const id = v2 ? "m1:reasoning:0" : "r0"
  const textId = v2 ? "m1:text:1" : "t1"
  expect(await collect(turn.events)).toEqual([
    { type: "reasoning", id, text: "step " },
    { type: "reasoning", id, text: "one" },
    { type: "reasoning", id, text: "!" },
    { type: "reasoning", id, text: "er" },
    { type: "text", id: textId, phase: "final", messageId: "m1", text: "done" },
    { type: "terminal", outcome: "completed", reason: undefined },
  ])
})

test.each([false, true])("streams large OpenCode reasoning deltas without slicing accumulated text (v2=%s)", async v2 => {
  const count = 1000
  const chunk = "reasoning delta text"
  const feed: { type: string, payload: Record<string, unknown> }[] = []
  if (!v2) feed.push({ type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "" } } })
  for (let i = 0; i < count; i++) {
    feed.push(v2
      ? { type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, delta: chunk } }
      : { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", field: "text", delta: chunk } })
  }
  feed.push(v2
    ? { type: "session.reasoning.ended", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, text: chunk.repeat(count) + "!" } }
    : { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: chunk.repeat(count) + "!" } } })
  feed.push({ type: v2 ? "session.execution.succeeded" : "session.idle", payload: { sessionID: "s1" } })

  const origSlice = String.prototype.slice
  let accumulatedSlices = 0
  const sliceSpy = vi.spyOn(String.prototype, "slice").mockImplementation(function (this: string, start?: number, end?: number) {
    if (start !== undefined && start > 200 && end === undefined) accumulatedSlices++
    return origSlice.call(this, start, end)
  })
  try {
    const turn = mockOpenCodeStream(v2, feed)
    await turn.ready
    const events = await collect(turn.events)
    const reasoning = events.filter(event => event.type === "reasoning")
    expect(reasoning).toHaveLength(count + 1)
    expect(reasoning.map(event => event.text).join("")).toBe(chunk.repeat(count) + "!")
    expect(accumulatedSlices).toBe(1)
  }
  finally {
    sliceSpy.mockRestore()
  }
})

test("resolves v1 deltas omitting both part.type and data.field and handles shorter snapshots", async () => {
  const feed: { type: string, payload: Record<string, unknown> }[] = [
    { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "abcdef" } } },
    // Omit both part.type and data.field on v1 delta -> resolves to reasoning from reasoningLengths
    { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", delta: "gh" } },
    // Shorter snapshot emits nothing and updates emitted length to snapshot.length
    { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "ab" } } },
    { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "r0", type: "reasoning", text: "abcd" } } },
    { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "r0", delta: "!" } },
    // Register text part then omit both part.type and data.field on delta -> resolves to text from textBlocks
    { type: "message.part.updated", payload: { part: { sessionID: "s1", messageID: "m1", id: "t0", type: "text", text: "" } } },
    { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "t0", delta: "hello " } },
    { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "t0", delta: "world" } },
    // Unknown part omitting both type and field is ignored cleanly
    { type: "message.part.delta", payload: { sessionID: "s1", messageID: "m1", partID: "unknown", delta: "ignored" } },
    { type: "session.idle", payload: { sessionID: "s1" } },
  ]
  const turn = mockOpenCodeStream(false, feed)
  await turn.ready
  expect(await collect(turn.events)).toEqual([
    { type: "reasoning", id: "r0", text: "abcdef" },
    { type: "reasoning", id: "r0", text: "gh" },
    { type: "reasoning", id: "r0", text: "cd" },
    { type: "reasoning", id: "r0", text: "!" },
    { type: "text", id: "t0", phase: "final", messageId: "m1", text: "hello world" },
    { type: "terminal", outcome: "completed", reason: undefined },
  ])
})

test("handles 5000 reasoning blocks interleaved with tool flushes cleanly", async () => {
  const feed: { type: string, payload: Record<string, unknown> }[] = []
  for (let i = 0; i < 5000; i++) {
    feed.push({ type: "session.reasoning.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: i, delta: `r${i}` } })
    if (i % 25 === 0) {
      const toolId = `tool_${i}`
      feed.push({ type: "session.tool.called", payload: { sessionID: "s1", id: toolId, name: "read", input: { i } } })
      feed.push({ type: "session.tool.success", payload: { sessionID: "s1", id: toolId, name: "read", output: "ok" } })
    }
  }
  feed.push({ type: "session.text.delta", payload: { sessionID: "s1", assistantMessageID: "m1", ordinal: 9999, delta: "done" } })
  feed.push({ type: "session.execution.succeeded", payload: { sessionID: "s1" } })

  const turn = mockOpenCodeStream(true, feed)
  await turn.ready
  const events = await collect(turn.events)
  expect(events.filter(event => event.type === "reasoning")).toHaveLength(5000)
  expect(events.filter(event => event.type === "tool-start")).toHaveLength(200)
  expect(events.filter(event => event.type === "tool-end")).toHaveLength(200)
  expect(events.filter(event => event.type === "text")).toEqual([
    { type: "text", id: "m1:text:9999", phase: "final", messageId: "m1", text: "done" },
  ])
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "completed" })
})

test.each([false, true])("keeps two interleaved sessions apart when one mentions the other's id (v2=%s)", async v2 => {
  const text = (sessionID: string, value: string) => v2
    ? { type: "session.text.ended", payload: { sessionID, assistantMessageID: "m_" + sessionID, ordinal: 0, text: value } }
    : { type: "message.part.updated", payload: { part: { sessionID, messageID: "m_" + sessionID, id: "p_" + sessionID, type: "text", text: value } } }
  const end = (sessionID: string) => ({ type: v2 ? "session.execution.succeeded" : "session.idle", payload: { sessionID } })
  const feed = [
    text("ses_a", "from a"), text("ses_b", "from b"),
    text("ses_b", "from b about ses_a"), end("ses_b"),
    text("ses_a", "from a, done"), end("ses_a"),
  ]
  const parse = vi.spyOn(JSON, "parse")
  onTestFinished(() => parse.mockRestore())
  const run = async (session: string) => {
    parse.mockClear()
    const turn = mockOpenCodeStream(v2, feed, session)
    await turn.ready
    const events = await collect(turn.events)
    return { events, parsed: parse.mock.calls.length }
  }
  // Session a parses its own three events and the one that mentions it, but reports only its own text.
  expect(await run("ses_a")).toMatchObject({ parsed: 4, events: [
    { type: "text", phase: "final", messageId: "m_ses_a", text: "from a, done" }, { type: "terminal", outcome: "completed" },
  ] })
  expect(await run("ses_b")).toMatchObject({ parsed: 3, events: [
    { type: "text", phase: "final", messageId: "m_ses_b", text: "from b about ses_a" }, { type: "terminal", outcome: "completed" },
  ] })
})

test("closes the event stream when a permission reply fails", async () => {
  let subscription: AbortSignal | undefined
  const api = {
    prefix: "", v2: false,
    async json(path: string) {
      if (path.startsWith("/permission/")) throw new Error("reply refused")
    },
    async subscribe(signal: AbortSignal) {
      subscription = signal
      return (async function* () {
        yield new TextEncoder().encode("data: " + JSON.stringify({ type: "permission.asked", properties: { sessionID: "s1", id: "per" } }) + "\n\n")
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
      })()
    },
  } as unknown as Server
  const turn = openCodeTurn(api, "s1", {}, "hello", [], true)
  await turn.ready
  expect(await collect(turn.events)).toEqual([{ type: "terminal", outcome: "failed", reason: "reply refused" }])
  await vi.waitFor(() => expect(subscription?.aborted).toBe(true))
})
