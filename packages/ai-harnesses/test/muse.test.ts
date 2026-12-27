import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test, vi } from "vitest"
import { muse } from "../src/muse.js"
import { museTurn } from "../src/muse-turn.js"
import type { OpenOptions } from "../src/shared.js"
import { collect } from "./fixtures/events.js"

async function fixture(mcp = true) {
  const cwd = await mkdtemp(join(tmpdir(), "muse-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const agent = muse({
    cwd, settings: { binaryPath: process.execPath },
    args: [fileURLToPath(new URL("fixtures/muse.mjs", import.meta.url)), "--option"],
    environment: { LOG, META_API_KEY: "fixture", MCP: mcp ? "yes" : "no" }, model: "muse-test",
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  return { agent, cwd, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

test("Muse owns the start command ID, streams early events and matches native approvals and input", async () => {
  const { agent, cwd, frames } = await fixture()
  const session = await agent.open()
  onTestFinished(() => session.close())
  await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
  const turn = await session.start({ text: "hello", attachments: [{ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 5 }] })
  const seen = []
  for await (const event of turn.events) {
    seen.push(event)
    if (event.type === "reasoning") {
      expect(await turn.steer("stale")).toBe("unavailable")
      expect(await turn.steer("more")).toBe("accepted")
    }
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { where: ["here", "there", "note"] } })
  }
  expect(seen.map(event => event.type)).toEqual(["reasoning", "tool-start", "approval", "decision", "tool-end", "input", "answered", "text", "text", "usage", "usage", "terminal"])
  expect(seen[4]).toMatchObject({ name: "shell", input: { command: "pwd" }, output: "cwd" })
  expect(seen.filter(event => event.type === "text").map(event => event.text).join("")).toBe("done")
  expect(seen.at(-1)).toMatchObject({ outcome: "completed", usage: { usageStatus: "complete", inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, reasoningTokens: 1, cacheCreationTokens: 1 } })
  expect(await turn.steer("late")).toBe("unavailable")
  const wire = await frames()
  expect(wire[0]).toEqual({ args: ["--option", "serve", "--trust-workspace"], cwd, key: "fixture" })
  expect(wire[1]).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { capabilities: { requestedCapabilities: ["sessionMcp"] } } })
  expect(wire[2]).toMatchObject({ method: "initialized" })
  expect(wire[3].params).toMatchObject({
    sessionId: session.cursor, modelId: "muse-test", providerId: "meta", workspaceRoot: cwd, approvalMode: "promptUnmatched",
    config: { mcpServers: { tools: { transport: "streamableHttp", url: "http://localhost/mcp", headers: { Authorization: "Bearer fixture" } } } },
  })
  expect(wire[4].params).toMatchObject({
    commandId: turn.id, sessionId: session.cursor, input: [{ type: "text", text: "hello" }, { type: "image", mediaType: "image/png", base64Data: "aW1hZ2U=" }],
  })
  expect(wire[5]).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
  expect(wire[7].params).toMatchObject({ expectedTurnId: turn.id })
  expect(wire[8].params).toMatchObject({ approvalId: "permission", requirementId: { approvalId: "permission", sourceIndex: 2 }, choiceId: "once" })
  expect(wire[9].params).toMatchObject({ userInputId: "select", answers: [{ questionId: "where", selectedLabels: ["here", "there"], note: "note" }] })
  const ids = [session.cursor, ...wire.slice(3).filter(frame => frame.method).map(frame => frame.params.commandId)]
  expect(new Set(ids).size).toBe(ids.length)
  for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  await session.close()
  await expect(access(session.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
})

test("Muse inspects read-only, resumes and interrupts the exact turn", async () => {
  const { agent, frames } = await fixture()
  expect(await agent.inspect()).toMatchObject({ status: "ready", models: [{ slug: "muse-test" }] })
  expect((await frames())[0].args).toEqual(["--option", "serve", "--disable-shell", "--disable-write", "--no-session-log"])
  const session = await agent.open("saved")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(true)
  const turn = await session.start({ text: "wait" })
  await turn.interrupt()
  expect(await collect(turn.events)).toMatchObject([{ outcome: "aborted" }])
  const wire = await frames()
  expect(wire.slice(-5).map(frame => frame.method)).toEqual(["session/resume", "session/setApprovalMode", "session/setModel", "turn/start", "turn/interrupt"])
  expect(wire.at(-1).params).toMatchObject({ sessionId: "saved", turnId: turn.id })
  const next = await session.start({ text: "deny" })
  for await (const event of next.events) {
    if (event.type === "approval") await next.respond(event.id, { approved: false })
  }
  expect((await frames()).at(-1).params.choiceId).toBe("stop")
})

test("Muse only replaces a missing session and never replays an unowned turn", async () => {
  const { agent, frames } = await fixture()
  await expect(agent.open("other")).rejects.toThrow("resume failed")
  const session = await agent.open("gone")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  await expect(session.start({ text: "mismatch" })).rejects.toThrow("different turn")
  const wire = await frames()
  expect(wire.filter(frame => frame.method === "session/start")).toHaveLength(1)
  expect(wire.filter(frame => frame.method === "turn/start")).toHaveLength(1)
})

test("Muse requires sessionMcp before sending configuration", async () => {
  const { agent, frames } = await fixture(false)
  await expect(agent.open()).rejects.toThrow("sessionMcp")
  expect((await frames()).some(frame => frame.method === "session/start")).toBe(false)
})

test("Muse stops on close while the handshake is pending", async () => {
  const options = { command: process.execPath, args: ["-e", "process.stdin.resume()", "--"], environment: {} }
  let closing: Promise<void> | undefined
  const agent = muse({ ...options, onConnect(connection) { closing = connection.close() } })
  await expect(agent.open()).rejects.toThrow("muse closed")
  await closing
})

const museOptions: OpenOptions = {
  cwd: process.cwd(), threadId: "t1", runtimeMode: "approval-required",
  environment: {}, settings: {}, onConnect() {},
}

test("preserves exact Muse delta semantics across summaries, fallbacks, snapshots and multiple items", async () => {
  const turn = museTurn("s1", "t1", async () => ({}), museOptions)
  const received = collect(turn.handle.events)
  const send = (method: string, params: Record<string, unknown>) => turn.receive({ method, params: { sessionId: "s1", turnId: "t1", ...params } })

  // Normal text streaming + empty delta + mid-stream repeating/extending snapshots + lagging snapshot + completion
  send("item/started", { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 1, text: "" } })
  send("item/delta", { itemId: "m1", field: "text", delta: "hel" })
  send("item/delta", { itemId: "m1", field: "text", delta: "" })
  send("item/delta", { itemId: "m1", field: "text", delta: "lo" })
  send("item/updated", { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 2, text: "hello" } })
  send("item/updated", { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 3, text: "hello!" } })
  send("item/delta", { itemId: "m1", field: "text", delta: " world" })
  send("item/updated", { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 4, text: "short" } })
  send("item/delta", { itemId: "m1", field: "text", delta: "er" })
  send("item/completed", { item: { itemId: "m1", kind: "agentMessage", status: "completed", revision: 5, text: "shorter." } })
  send("item/delta", { itemId: "m1", field: "text", delta: "ignored" })

  // Multi-paragraph summary.0 -> summary.1 -> summary.2 + out-of-order updates + summary while text is set
  send("item/started", { item: { itemId: "r1", kind: "reasoning", status: "inProgress", revision: 1, summary: [""] } })
  send("item/delta", { itemId: "r1", field: "summary.0", delta: "ab" })
  send("item/delta", { itemId: "r1", field: "summary.0", delta: "" })
  send("item/delta", { itemId: "r1", field: "summary.1", delta: "cd" })
  send("item/delta", { itemId: "r1", field: "summary.1", delta: "e" })
  send("item/delta", { itemId: "r1", field: "summary.2", delta: "f" })
  send("item/delta", { itemId: "r1", field: "summary.0", delta: "XY" })
  send("item/completed", { item: { itemId: "r1", kind: "reasoning", status: "completed", revision: 2, summary: ["abXY", "cde", "f!"] } })

  // Out-of-order jump (summary.0 -> summary.2 -> summary.1) starting without summary array
  send("item/started", { item: { itemId: "r2", kind: "reasoning", status: "inProgress", revision: 1 } })
  send("item/delta", { itemId: "r2", field: "summary.0", delta: "a" })
  send("item/delta", { itemId: "r2", field: "summary.2", delta: "c" })
  send("item/delta", { itemId: "r2", field: "summary.2", delta: "d" })
  send("item/delta", { itemId: "r2", field: "summary.1", delta: "b" })

  // fallbackText -> text transition (shorter than fallback, then extending past fallback) + ignored summary delta once text exists
  send("item/started", { item: { itemId: "m2", kind: "agentMessage", status: "inProgress", revision: 1, fallbackText: "hello" } })
  send("item/delta", { itemId: "m2", field: "text", delta: "hi" })
  send("item/delta", { itemId: "m2", field: "text", delta: " there" })
  send("item/delta", { itemId: "m2", field: "summary.0", delta: "ignored" })

  // fallbackText -> summary.0 transition + interleaved tool visibleOutput delta
  send("item/started", { item: { itemId: "r3", kind: "reasoning", status: "inProgress", revision: 1, fallbackText: "abcd" } })
  send("item/delta", { itemId: "r3", field: "summary.0", delta: "xy" })
  send("item/delta", { itemId: "r3", field: "summary.0", delta: "z!" })
  send("item/started", { item: { itemId: "t1", kind: "toolCall", tool: "shell", status: "inProgress", revision: 1 } })
  send("item/delta", { itemId: "t1", field: "visibleOutput", delta: "out" })
  send("item/completed", { item: { itemId: "t1", kind: "toolCall", tool: "shell", status: "completed", revision: 2, visibleOutput: "out" } })

  send("turn/completed", { terminal: "completed" })
  expect(await received).toEqual([
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: "hel" },
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: "lo" },
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: "!" },
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: " world" },
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: "er" },
    { type: "text", id: "m1", messageId: "m1", phase: "final", text: "." },
    { type: "reasoning", id: "r1", text: "ab" },
    { type: "reasoning", id: "r1", text: "\ncd" },
    { type: "reasoning", id: "r1", text: "e" },
    { type: "reasoning", id: "r1", text: "\nf" },
    { type: "reasoning", id: "r1", text: "\nf" },
    { type: "reasoning", id: "r1", text: "!" },
    { type: "reasoning", id: "r2", text: "a" },
    { type: "reasoning", id: "r2", text: "\n\nc" },
    { type: "reasoning", id: "r2", text: "d" },
    { type: "reasoning", id: "r2", text: "d" },
    { type: "text", id: "m2", messageId: "m2", phase: "final", text: "hello" },
    { type: "text", id: "m2", messageId: "m2", phase: "final", text: " there" },
    { type: "reasoning", id: "r3", text: "abcd" },
    { type: "reasoning", id: "r3", text: "z!" },
    { type: "tool-start", id: "t1", name: "shell", input: undefined },
    { type: "data", id: "t1", kind: "item/delta", value: "out" },
    { type: "tool-end", id: "t1", name: "shell", input: undefined, durationMs: undefined, output: "out", error: undefined },
    { type: "terminal", outcome: "completed", usage: undefined, reason: undefined },
  ])
})

test("streams large Muse text and summary deltas without per-delta join or slice", async () => {
  const turn = museTurn("s1", "t1", async () => ({}), museOptions)
  const received = collect(turn.handle.events)
  const send = (method: string, params: Record<string, unknown>) => turn.receive({ method, params: { sessionId: "s1", turnId: "t1", ...params } })
  const count = 2000
  const chunk = "hello world "

  send("item/started", { item: { itemId: "r1", kind: "reasoning", status: "inProgress", revision: 1, summary: [""] } })
  send("item/started", { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 1, text: "" } })

  const joinSpy = vi.spyOn(Array.prototype, "join")
  const sliceSpy = vi.spyOn(String.prototype, "slice")
  try {
    for (let i = 0; i < count; i++) {
      send("item/delta", { itemId: "r1", field: "summary.0", delta: chunk })
      send("item/delta", { itemId: "m1", field: "text", delta: chunk })
    }
    expect(joinSpy).toHaveBeenCalledTimes(0)
    expect(sliceSpy).toHaveBeenCalledTimes(0)

    for (let i = 0; i < 500; i++) {
      send("item/delta", { itemId: "r1", field: "summary.1", delta: chunk })
    }
    // Only the initial transition to summary.1 falls back to join+slice once.
    expect(joinSpy.mock.calls.length).toBeLessThanOrEqual(2)
    expect(sliceSpy.mock.calls.length).toBeLessThanOrEqual(1)
  }
  finally {
    joinSpy.mockRestore()
    sliceSpy.mockRestore()
  }

  send("item/completed", { item: { itemId: "r1", kind: "reasoning", status: "completed", revision: 2, summary: [chunk.repeat(count), chunk.repeat(500) + "!"] } })
  send("item/completed", { item: { itemId: "m1", kind: "agentMessage", status: "completed", revision: 2, text: chunk.repeat(count) + "!" } })
  send("turn/completed", { terminal: "completed" })

  const events = await received
  const reasoning = events.filter(event => event.type === "reasoning").map(event => event.text).join("")
  const text = events.filter(event => event.type === "text").map(event => event.text).join("")
  expect(reasoning).toBe(chunk.repeat(count) + "\n" + chunk.repeat(500) + "!")
  expect(text).toBe(chunk.repeat(count) + "!")
})

test("streams userShell and toolCall visibleOutput without re-parsing args and falls back on completion", async () => {
  const turn = museTurn("s1", "t1", async () => ({}), museOptions)
  const received = collect(turn.handle.events)
  const send = (method: string, params: Record<string, unknown>) => turn.receive({ method, params: { sessionId: "s1", turnId: "t1", ...params } })

  const parseSpy = vi.spyOn(JSON, "parse")
  try {
    // userShell with non-JSON commandText + many visibleOutput/output deltas + omitted visibleOutput on completion
    send("item/started", { item: { itemId: "sh1", kind: "userShell", status: "inProgress", revision: 1, commandText: "echo hello && pwd" } })
    const afterStart = parseSpy.mock.calls.length
    for (let i = 0; i < 100; i++) {
      send("item/delta", { itemId: "sh1", field: i % 2 === 0 ? "visibleOutput" : "output", delta: `line-${i}\n` })
    }
    // Mid-stream inProgress snapshot must not call toolArgs either
    send("item/updated", { item: { itemId: "sh1", kind: "userShell", status: "inProgress", revision: 2, commandText: "echo hello && pwd" } })
    send("item/delta", { itemId: "sh1", field: "visibleOutput", delta: "after-reset-" })
    send("item/delta", { itemId: "sh1", field: "output", delta: "tail" })
    expect(parseSpy.mock.calls.length).toBe(afterStart)

    send("item/completed", { item: { itemId: "sh1", kind: "userShell", status: "completed", revision: 3, commandText: "echo hello && pwd", durationMs: 12 } })
    expect(parseSpy.mock.calls.length).toBe(afterStart + 1)

    // toolCall with valid JSON args + visibleOutput deltas + explicit visibleOutput on completion
    send("item/started", { item: { itemId: "tc1", kind: "toolCall", tool: "shell", status: "inProgress", revision: 1, args: '{"command":"ls"}' } })
    const afterToolStart = parseSpy.mock.calls.length
    send("item/delta", { itemId: "tc1", field: "visibleOutput", delta: "chunk1-" })
    send("item/delta", { itemId: "tc1", field: "visibleOutput", delta: "chunk2" })
    expect(parseSpy.mock.calls.length).toBe(afterToolStart)
    send("item/completed", { item: { itemId: "tc1", kind: "toolCall", tool: "shell", status: "completed", revision: 2, args: '{"command":"ls"}', visibleOutput: "final-override" } })
    expect(parseSpy.mock.calls.length).toBe(afterToolStart + 1)

    send("item/started", { item: { itemId: "progress", kind: "toolCall", tool: "search", status: "inProgress", revision: 1 } })
    send("item/delta", { itemId: "progress", field: "visibleOutput", delta: "working…" })
    send("item/completed", { item: { itemId: "progress", kind: "toolCall", tool: "search", status: "completed", revision: 2, result: { matches: 3 } } })

    // toolCall without visibleOutput on completion falls back to streamed chunks
    send("item/started", { item: { itemId: "tc2", kind: "toolCall", tool: "shell", status: "inProgress", revision: 1, args: '{"command":"date"}' } })
    send("item/delta", { itemId: "tc2", field: "visibleOutput", delta: "partA" })
    send("item/delta", { itemId: "tc2", field: "output", delta: "partB" })
    send("item/completed", { item: { itemId: "tc2", kind: "toolCall", tool: "shell", status: "completed", revision: 2, args: '{"command":"date"}' } })
  }
  finally {
    parseSpy.mockRestore()
  }

  send("turn/completed", { terminal: "completed" })
  const events = await received
  const toolEnds = events.filter(event => event.type === "tool-end")
  expect(toolEnds).toEqual([
    { type: "tool-end", id: "sh1", name: "userShell", input: "echo hello && pwd", durationMs: 12, output: "after-reset-tail", error: undefined },
    { type: "tool-end", id: "tc1", name: "shell", input: { command: "ls" }, durationMs: undefined, output: "final-override", error: undefined },
    expect.objectContaining({ id: "progress", output: { matches: 3 } }),
    { type: "tool-end", id: "tc2", name: "shell", input: { command: "date" }, durationMs: undefined, output: "partApartB", error: undefined },
  ])
  expect(events.filter(event => event.type === "data")).toHaveLength(107)
})

test("preserves out-of-order summary.0/summary.1 tail parity across large slot buffers", async () => {
  const turn = museTurn("s1", "t1", async () => ({}), museOptions)
  const received = collect(turn.handle.events)
  const send = (method: string, params: Record<string, unknown>) => turn.receive({ method, params: { sessionId: "s1", turnId: "t1", ...params } })

  send("item/started", { item: { itemId: "r", kind: "reasoning", status: "inProgress", revision: 1, summary: [""] } })
  const refSummary: string[] = [""]
  let refLen = 0
  const expected: string[] = []
  const apply = (idx: number, delta: string) => {
    send("item/delta", { itemId: "r", field: `summary.${idx}`, delta })
    refSummary[idx] = (refSummary[idx] ?? "") + delta
    const full = refSummary.join("\n")
    const suffix = full.slice(refLen)
    refLen = full.length
    if (suffix) expected.push(suffix)
  }

  for (let i = 0; i < 200; i++) apply(0, `p0-${i} `)
  apply(1, "sec1-")
  apply(1, "end")
  apply(0, "LATE")
  apply(2, "sec2")
  apply(1, "+mid")
  apply(0, "++")
  send("item/updated", { item: { itemId: "r", kind: "reasoning", status: "inProgress", revision: 2, summary: [refSummary[0], refSummary[1], refSummary[2] + "!"] } })
  refSummary[2] += "!"
  refLen = refSummary.join("\n").length
  expected.push("!")
  apply(2, "?")
  send("turn/completed", { terminal: "completed" })

  const events = await received
  expect(events.filter(event => event.type === "reasoning").map(event => event.text)).toEqual(expected)
})
