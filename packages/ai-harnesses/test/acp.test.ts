import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { acp, antigravity, fx, gemini, getHarness, grok, kimi, kiro, type HarnessOptions, type Turn } from "../src/index.js"

async function fixture(scenario = "basic", overrides: HarnessOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "acp-fixture-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  const LOG = join(cwd, "log")
  const options = {
    cwd, command: process.execPath, args: [fileURLToPath(new URL("fixtures/acp.mjs", import.meta.url)), "--launcher"],
    environment: { LOG, SCENARIO: scenario, GEMINI_HOME: cwd, GEMINI_API_KEY: "fixture", GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid" },
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
    skillRoots: [cwd], model: "chosen", ...overrides,
  }
  return { cwd, options, frames: async () => (await readFile(LOG, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

async function collect(turn: Turn) {
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: true })
    if (event.type === "input") await turn.respond(event.id, { answers: { path: "file" } })
  }
  return events
}

const profiles = { acp, antigravity, fx, gemini, grok, kimi, kiro }
for (const [name, factory] of Object.entries(profiles)) {
  test("opens, configures and prompts " + name, async () => {
    const { cwd, options, frames } = await fixture("basic", { runtimeMode: "full-access" })
    const session = await factory(options).open()
    onTestFinished(() => session.close())
    expect(getHarness(name).open).toBeTypeOf("function")
    expect(session.cursor).toBe("fixture")
    expect(session.resumed).toBe(false)
    await writeFile(join(session.attachmentsDirectory, "a.png"), "image")
    const events = await collect(await session.start({ text: "hello", attachments: [{ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 5 }] }))
    expect(events).toMatchObject([
      { type: "text", text: "done" }, { type: "data", kind: "context-usage" },
      { type: "usage", scope: "turn", tokens: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, cacheCreationTokens: 1, reasoningOutputTokens: 1 } },
      { type: "terminal", outcome: "completed" },
    ])
    const wire = await frames()
    const flags: Record<string, string[]> = {
      gemini: ["--acp"], kimi: ["acp"], acp: [], fx: ["acp"],
      antigravity: ["acp", "--gemini-dir", cwd, "--app-data-dir", "antigravity-acp"],
      grok: ["agent", "--always-approve", "stdio"], kiro: ["acp", "--agent-engine=v3", "--auth-method=cli"],
    }
    expect(wire[0]).toMatchObject({ args: ["--launcher", ...flags[name]], key: "fixture", gateway: "https://gateway.invalid" })
    const setup = wire.find(item => item.method === "session/new").params
    expect(setup).toMatchObject({ cwd, additionalDirectories: [cwd], mcpServers: [{ name: "tools", type: "http", headers: [{ name: "Authorization", value: "Bearer fixture" }] }] })
    expect(wire).toContainEqual(expect.objectContaining({ method: "session/set_config_option", params: expect.objectContaining({ configId: "model", value: "chosen" }) }))
    expect(wire.at(-1).params.prompt).toEqual([{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }, { type: "text", text: "hello" }])
    if (name === "fx") expect(setup._meta.fx.profileMcpServers).toBe(true)
    if (name === "grok") expect(wire[1].params._meta.clientType).toBe("extension")
    if (name === "antigravity") expect(wire[2].params.methodId).toBe("gemini-api-key")
    if (name === "kiro") expect(wire[3].params).toMatchObject({ configId: "autopilot", value: "on" })
  })
}

test("selects only the one-time permission and delivers tool, diff and input events", async () => {
  const { options, frames } = await fixture("permission")
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  const events = await collect(await session.start({ text: "edit" }))
  expect(events.map(item => item.type)).toEqual(["reasoning", "plan", "tool-start", "approval", "decision", "diff", "tool-end", "input", "answered", "text", "terminal"])
  const wire = await frames()
  expect(wire.find(item => item.id === "approval").result.outcome).toEqual({ outcome: "selected", optionId: "allow" })
  expect(wire.find(item => item.id === "question").result).toEqual({ action: "accept", content: { path: "file" } })
})

test("resumes and steers without sending a second prompt", async () => {
  const { options, frames } = await fixture("steer")
  const session = await kimi(options).open("fixture")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(true)
  const turn = await session.start({ text: "hello" })
  expect(await turn.steer("correction")).toBe("accepted")
  expect(await collect(turn)).toMatchObject([{ type: "text", text: "correction" }, { type: "terminal" }])
  const wire = await frames()
  expect(wire[2].method).toBe("session/resume")
  expect(wire.filter(item => item.method === "session/prompt")).toHaveLength(1)
  expect(wire.at(-1).params._meta.steering.idleBehavior).toBe("promptRequired")
})

test("keeps loaded history out of the new turn and reports unsupported steering", async () => {
  const { options } = await fixture("load")
  const session = await gemini(options).open("fixture")
  onTestFinished(() => session.close())
  const turn = await session.start({ text: "hello" })
  expect(await turn.steer("correction")).toBe("unsupported")
  expect((await collect(turn)).filter(item => item.type === "text")).toMatchObject([{ text: "done" }])
})

test("inspects auth and quota without starting a session", async () => {
  const { options, frames } = await fixture()
  expect(await acp(options).inspect()).toMatchObject({ auth: { status: "authenticated" }, usageLimits: { windows: [{ usedPercent: 35, kind: "session" }] } })
  expect((await frames()).map(item => item.method)).toEqual([undefined, "initialize", "auth/status", "quota/status"])
})

test("handles reported auth requirements before prompting", async () => {
  const { options, frames } = await fixture("auth", { settings: { authMethodId: "key" } })
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  expect((await frames()).find(item => item.method === "authenticate").params.methodId).toBe("key")
})

test("starts fresh on missing cursors and cancels Grok prompts explicitly", async () => {
  const { options, frames } = await fixture("interrupt")
  const session = await grok(options).open("missing")
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  const turn = await session.start({ text: "hello" })
  const stopping = turn.interrupt()
  expect(await turn.steer("while stopping")).toBe("unavailable")
  await stopping
  expect(await collect(turn)).toMatchObject([{ type: "terminal", outcome: "aborted" }])
  expect((await frames()).at(-1).params._meta.cancelTrigger).toBe("ctrl_c")
})

test("reports a disconnected agent once without replaying the input", async () => {
  const { options, frames } = await fixture("crash")
  const session = await gemini(options).open()
  onTestFinished(() => session.close())
  expect(await collect(await session.start({ text: "hello" }))).toMatchObject([{ type: "terminal", outcome: "failed" }])
  expect((await frames()).filter(frame => frame.method === "session/prompt")).toHaveLength(1)
})

test("runs the stdio bridge when the agent does not offer HTTP MCP", async () => {
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer fixture") return response.writeHead(401).end()
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n')
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const { options, frames } = await fixture("stdio", { mcp: async () => ({ endpoint: "http://127.0.0.1:" + address.port + "/mcp", authorizationHeader: "Bearer fixture" }) })
  const session = await antigravity(options).open()
  onTestFinished(() => session.close())
  const bridge = (await frames()).find(frame => frame.method === "session/new").params.mcpServers[0]
  expect(bridge.command).toBe("node")
  expect(bridge.args.join(" ")).not.toContain("Bearer fixture")
  const env = Object.fromEntries(bridge.env.map(({ name, value }: { name: string, value: string }) => [name, value]))
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, bridge.args, { env }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin!.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
  })
  expect(JSON.parse(output)).toMatchObject({ id: 1, result: { tools: [] } })
})

test("allows unattended edits only when every path stays in the workspace", async () => {
  const { cwd } = await fixture()
  const { acpEvents } = await import("../src/acp-events.js")
  const turn = acpEvents({
    cwd, threadId: "test", settings: {}, environment: {}, runtimeMode: "auto-accept-edits", approvalPolicy: "never", onConnect() {},
  })
  const request = (kind: "edit" | "move", rawInput?: unknown, locations?: { path: string }[]) => turn.permission({
    sessionId: "session", toolCall: { kind, toolCallId: "t", rawInput, locations },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  })
  expect((await request("edit", { path: "src/file" })).outcome).toMatchObject({ optionId: "allow" })
  expect((await request("edit", { path: "../outside" })).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("move", undefined, [{ path: "src/file" }])).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("move", { path: "src/file", destination: "../outside" })).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("move", { path: "src/file", destination: "src/new" })).outcome).toMatchObject({ optionId: "allow" })
  expect((await request("move", { oldPath: "src/file", newPath: "src/new" }, [{ path: "../outside" }])).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("move", { oldPath: "src/file", newPath: "src/new" })).outcome).toMatchObject({ optionId: "allow" })

  // Duplicate paths are deduplicated while preserving the 256-entry cap and non-string rejection.
  const duplicates = Array.from({ length: 100 }, () => ({ path: "src/file" }))
  expect((await request("edit", { path: "src/file" }, duplicates)).outcome).toMatchObject({ optionId: "allow" })
  const overCap = Array.from({ length: 257 }, () => ({ path: "src/file" }))
  expect((await request("edit", undefined, overCap)).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("edit", { path: 123 })).outcome).toMatchObject({ optionId: "deny" })

  // Symlink escape out of the workspace is still rejected.
  const outside = await mkdtemp(join(tmpdir(), "acp-outside-"))
  onTestFinished(() => rm(outside, { force: true, recursive: true }))
  await writeFile(join(outside, "secret.txt"), "secret")
  await symlink(outside, join(cwd, "escape"))
  expect((await request("edit", { path: "escape/secret.txt" })).outcome).toMatchObject({ optionId: "deny" })
  expect((await request("edit", { path: "escape/nested/new/file.txt" })).outcome).toMatchObject({ optionId: "deny" })

  // Nested new files, existing files in shared directories, leaf symlink escape, and parent symlink escape.
  await mkdir(join(cwd, "src", "sub"), { recursive: true })
  await writeFile(join(cwd, "src", "sub", "a.ts"), "a")
  await writeFile(join(cwd, "src", "sub", "b.ts"), "b")
  await symlink(join(outside, "secret.txt"), join(cwd, "src", "sub", "leaf-escape.ts"))
  await symlink(join(outside, "missing.txt"), join(cwd, "src", "sub", "dangling.ts"))
  await symlink(join(cwd, "src", "sub", "a.ts"), join(cwd, "src", "sub", "inside-link.ts"))

  // Multiple existing + nested new files in shared ancestors are allowed.
  expect((await request("edit", undefined, [
    { path: "src/sub/a.ts" },
    { path: "src/sub/b.ts" },
    { path: "src/sub/inside-link.ts" },
    { path: "new/deep/dir/one.ts" },
    { path: "new/deep/dir/two.ts" },
    { path: "new/deep/other/three.ts" },
    { path: "." },
  ])).outcome).toMatchObject({ optionId: "allow" })

  // Leaf symlink escape inside an ALREADY-cached safe directory in the same call is still rejected.
  expect((await request("edit", undefined, [
    { path: "src/sub/a.ts" },
    { path: "src/sub/leaf-escape.ts" },
  ])).outcome).toMatchObject({ optionId: "deny" })

  // Dangling leaf symlink inside a cached safe directory is rejected.
  expect((await request("edit", undefined, [
    { path: "src/sub/a.ts" },
    { path: "src/sub/dangling.ts" },
  ])).outcome).toMatchObject({ optionId: "deny" })

  // Parent symlink escape after a safe path in the same call is rejected.
  expect((await request("edit", undefined, [
    { path: "src/sub/a.ts" },
    { path: "escape/secret.txt" },
  ])).outcome).toMatchObject({ optionId: "deny" })

  // Missing cwd rejects cleanly instead of throwing.
  const missingCwd = acpEvents({
    cwd: join(cwd, "does-not-exist"), threadId: "test", settings: {}, environment: {}, runtimeMode: "auto-accept-edits", approvalPolicy: "never", onConnect() {},
  })
  expect((await missingCwd.permission({
    sessionId: "session", toolCall: { kind: "edit", toolCallId: "t", rawInput: { path: "file.txt" } },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  })).outcome).toMatchObject({ optionId: "deny" })
})

test("inspects ACP auth and quota in parallel with preserved dispatch order and error isolation", async () => {
  const parallel = await fixture("inspect-parallel")
  expect(await acp(parallel.options).inspect()).toMatchObject({
    status: "ready", auth: { status: "authenticated" }, usageLimits: { windows: [{ usedPercent: 35, kind: "session" }] },
  })
  expect((await parallel.frames()).map(item => item.method)).toEqual([undefined, "initialize", "auth/status", "quota/status"])

  const quotaFail = await fixture("inspect-quota-fail")
  expect(await acp(quotaFail.options).inspect()).toMatchObject({
    status: "ready", auth: { status: "authenticated" }, usageLimits: { windows: [], unavailable: { reason: "probeFailed" } },
  })

  const authFail = await fixture("inspect-auth-fail")
  expect(await acp(authFail.options).inspect()).toMatchObject({ status: "error" })
})

test("starts fresh only for Gemini's missing project session response", async () => {
  const cursor = crypto.randomUUID()
  const missing = await fixture("gemini-missing")
  const session = await gemini(missing.options).open(cursor)
  onTestFinished(() => session.close())
  expect(session.resumed).toBe(false)
  expect((await missing.frames()).map(frame => frame.method).filter(method => method?.startsWith("session/"))).toEqual([
    "session/resume", "session/new", "session/set_config_option",
  ])
  const other = await fixture("gemini-read-error")
  await expect(gemini(other.options).open(cursor)).rejects.toThrow("Internal error")
  expect((await other.frames()).some(frame => frame.method === "session/new")).toBe(false)
})
