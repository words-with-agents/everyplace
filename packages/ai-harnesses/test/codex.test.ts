import { access, copyFile, chmod, link, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { codex, getHarness, nativeCodex } from "../src/index.ts"
import { linkSharedHome } from "../src/codex-shadow.ts"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture(scenario = "") {
  const cwd = await mkdtemp(join(tmpdir(), "harness-"))
  cleanup.push(() => rm(cwd, { force: true, recursive: true }))
  const command = join(cwd, "codex")
  const log = join(cwd, "frames")
  await copyFile(new URL("./fixtures/codex.cjs", import.meta.url), command)
  await chmod(command, 0o700)
  const options = {
    command, cwd, threadId: "app", args: ["-c", 'model_provider="fixture"'],
    environment: { PATH: process.env.PATH, GATEWAY: "fixture", CODEX_HOME: cwd, LOG: log, SCENARIO: scenario },
    runtimeMode: "approval-required" as const,
    onConnect({ close }: { close(): Promise<void> }) { cleanup.push(close) },
  }
  return { options, frames: async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)) }
}

const test = it.skipIf(process.platform === "win32")

test("inspects auth, quota windows and model names without starting a thread", async () => {
  const { options, frames } = await fixture()
  expect(await nativeCodex.inspect(options)).toMatchObject({
    auth: { status: "authenticated" }, models: [{ slug: "fixture", aliases: ["model"] }, { slug: "other" }],
    usageLimits: { windows: [{ kind: "session", usedPercent: 35, resetsAt: new Date(1900000000000).toISOString() }, { kind: "weekly", usedPercent: 100 }] },
  })
  expect((await frames()).map(frame => frame.method)).not.toContain("thread/start")
})

test("a model list that repeats its cursor does not keep the inspection waiting", async () => {
  const { options } = await fixture("repeated-cursor")
  expect(await nativeCodex.inspect(options)).toMatchObject({ auth: { status: "authenticated" }, models: undefined })
})

test("passes inline images, MCP headers and Skill roots and steers only the current turn", async () => {
  const { options, frames } = await fixture()
  const session = await nativeCodex.open({
    ...options, cursor: "thread", skillRoots: [options.cwd],
    mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  expect(session.resumed).toBe(true)
  await writeFile(join(session.attachmentsDirectory, "pic.detail.png"), "other")
  await writeFile(join(session.attachmentsDirectory, "pic.png"), "image")
  const turn = await session.start({ text: "Hello", attachments: [{ id: "pic", type: "image", name: "test", mimeType: "image/png", sizeBytes: 5 }] })
  expect(await turn.steer("more")).toBe("accepted")
  expect(await turn.steer("late")).toBe("unavailable")
  const events = []
  for await (const event of turn.events) {
    events.push(event)
    if (event.type === "approval") await turn.respond(event.id, { approved: false })
    if (event.type === "input") await turn.respond(event.id, { answers: { scope: "workspace" } })
  }
  expect(events).toMatchObject([
    { type: "text", text: "Checking", phase: "commentary" },
    { type: "approval", id: "7" }, { type: "decision", approved: false },
    { type: "input", id: "q" }, { type: "answered", answers: { scope: "workspace" } },
    { type: "tool-start", name: "lookup", input: { scope: "workspace" } },
    { type: "tool-end", output: "ok", durationMs: 42 },
    { type: "reasoning", text: "Thinking" }, { type: "text", text: "Ready", phase: "final" },
    { type: "usage", scope: "response", responseId: "r2", tokens: { inputTokens: 10, outputTokens: 4, usedTokens: 14, totalProcessedTokens: 28, cachedInputTokens: 2, cacheCreationTokens: 3, reasoningOutputTokens: 1 } },
    { type: "terminal", outcome: "completed" },
  ])
  expect(await turn.steer("after")).toBe("unavailable")
  const wire = await frames()
  expect(wire.filter(frame => frame.method === "turn/start")).toHaveLength(1)
  expect(wire.filter(frame => frame.method === "turn/steer")).toHaveLength(2)
  expect(wire).toEqual(expect.arrayContaining([
    { args: ["app-server", ...options.args], gateway: "fixture", home: options.cwd },
    expect.objectContaining({ method: "skills/extraRoots/set", params: { extraRoots: [options.cwd] } }),
    expect.objectContaining({ method: "thread/resume", params: expect.objectContaining({ config: { mcp_servers: { tools: { url: "http://localhost/mcp", http_headers: { Authorization: "Bearer fixture" } } } } }) }),
    expect.objectContaining({ method: "turn/start", params: expect.objectContaining({ input: [expect.objectContaining({ text: "Hello" }), { type: "image", url: "data:image/png;base64,aW1hZ2U=" }], sandboxPolicy: { type: "readOnly" }, approvalPolicy: "untrusted" }) }),
    expect.objectContaining({ method: "turn/steer", params: expect.objectContaining({ expectedTurnId: "active" }) }),
    { id: 7, result: { decision: "decline" } },
    { id: "q", result: { answers: { scope: { answers: ["workspace"] } } } },
  ]))
})

test("starts fresh on a missing rollout and can still interrupt after the caller aborts", async () => {
  const { options, frames } = await fixture("interrupt")
  const controller = new AbortController()
  const sandboxPolicy = { type: "workspaceWrite", networkAccess: true }
  const session = await nativeCodex.open({ ...options, signal: controller.signal, runtimeMode: "auto-accept-edits", sandboxPolicy, approvalPolicy: "never", cursor: "missing" })
  expect(session.resumed).toBe(false)
  const turn = await session.start({ text: "Hello" })
  controller.abort()
  const stopping = turn.interrupt()
  expect(await turn.steer("while stopping")).toBe("unavailable")
  await stopping
  let last
  for await (const event of turn.events) last = event
  expect(last).toMatchObject({ type: "terminal", outcome: "aborted" })
  expect((await frames()).find(frame => frame.method === "turn/start").params).toMatchObject({ approvalPolicy: "never", sandboxPolicy })
  await session.close()
  await expect(access(session.attachmentsDirectory)).rejects.toMatchObject({ code: "ENOENT" })
})

test("does not replace a busy thread or replay a disconnected launch", async () => {
  for (const scenario of ["busy", "disconnect"]) {
    const { options, frames } = await fixture(scenario)
    await expect(nativeCodex.open({ ...options, cursor: "busy" })).rejects.toThrow(scenario === "busy" ? "busy" : "disconnected")
    expect((await frames()).map(frame => frame.method)).not.toContain("thread/start")
  }
})

test("opens a standalone Codex session with read-only defaults and a reusable cursor", async () => {
  const { options, frames } = await fixture()
  const agent = codex({ command: options.command, environment: options.environment, cwd: options.cwd })
  const session = await agent.open()
  const cursor = session.cursor
  await session.close()
  expect(typeof cursor).toBe("string")
  const resumed = await agent.open(cursor)
  try {
    expect(resumed.resumed).toBe(true)
    expect((await frames()).find(frame => frame.method === "thread/start").params.sandbox).toBe("read-only")
  }
  finally {
    await resumed.close()
  }
})

test("uses the same private Codex credentials and shared sessions to inspect and run", async () => {
  const { options, frames } = await fixture()
  const homePath = join(options.cwd, "shared")
  const shadowHomePath = join(options.cwd, "account")
  const driver = getHarness("codex")
  for (const path of [homePath, shadowHomePath]) {
    await mkdir(path)
    await writeFile(join(path, "auth.json"), path)
  }
  await writeFile(join(homePath, "config.toml"), "config")
  await symlink(join(homePath, "models_cache.json"), join(shadowHomePath, "models_cache.json"))
  const launch = { ...options, settings: { homePath, shadowHomePath } }
  expect(await driver.inspect(launch)).toMatchObject({ status: "ready" })
  const session = await driver.open({ ...launch, cursor: "thread" })
  expect(session.resumed).toBe(true)
  expect(session.model).toBe("gpt-6-astra")
  await session.close()
  expect(await realpath(join(shadowHomePath, "sessions"))).toBe(join(homePath, "sessions"))
  expect(await readFile(join(shadowHomePath, "config.toml"), "utf8")).toBe("config")
  expect(await readFile(join(shadowHomePath, "auth.json"), "utf8")).toBe(shadowHomePath)
  await writeFile(join(homePath, "models_cache.json"), "private")
  await expect(access(join(shadowHomePath, "models_cache.json"))).rejects.toMatchObject({ code: "ENOENT" })
  const source = join(shadowHomePath, ".tmp", "bundled-marketplaces", "openai-bundled")
  const wire = await frames()
  const launchArgs = ["app-server", "-c", "marketplaces.openai-bundled.source=" + JSON.stringify(source), ...options.args]
  expect(wire.filter(frame => frame.args)).toMatchObject([
    { home: shadowHomePath, args: launchArgs }, { home: shadowHomePath, args: launchArgs },
  ])
  expect(wire.find(frame => frame.method === "thread/resume").params.model).toBe("gpt-6-astra")
})

test("rejects account aliases, credential links and home conflicts without spawning Codex", async () => {
  const { options } = await fixture()
  const homePath = join(options.cwd, "shared")
  const shadowHomePath = join(options.cwd, "shadow")
  const open = (path: string) => getHarness("codex").open({ ...options, settings: { homePath, shadowHomePath: path } })
  await mkdir(homePath)
  await symlink(homePath, shadowHomePath)
  await expect(open(homePath)).rejects.toThrow("different")
  await expect(open(shadowHomePath)).rejects.toThrow("different")
  await rm(shadowHomePath)
  await mkdir(shadowHomePath)
  await symlink(join(homePath, "auth.json"), join(shadowHomePath, "auth.json"))
  await expect(open(shadowHomePath)).rejects.toThrow("private file")
  await rm(join(shadowHomePath, "auth.json"))
  await writeFile(join(shadowHomePath, "sessions"), "keep")
  await expect(open(shadowHomePath)).rejects.toThrow("Conflicting")
  expect(await readFile(join(shadowHomePath, "sessions"), "utf8")).toBe("keep")
  await expect(access(options.environment.LOG)).rejects.toMatchObject({ code: "ENOENT" })
})

test.each([
  [String.raw`/bin/bash -lc 'echo '\''hi'\'''`, "echo 'hi'"],
  [String.raw`/bin/zsh -lc "printf \"%s\" \$HOME"`, 'printf "%s" $HOME'],
  ["pnpm test", "pnpm test"],
])("unwraps %s and preserves named MCP calls, durations and failures", async (command, title) => {
  const { options } = await fixture("tools")
  const session = await nativeCodex.open({
    ...options, mcp: async () => ({ name: "app", endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }),
  })
  const turn = await session.start({ text: command })
  const events = []
  for await (const event of turn.events) if (event.type === "tool-start" || event.type === "tool-end") events.push(event)
  const call = { name: "lookup", input: { query: "books" }, title: "catalog · lookup" }
  expect(events).toMatchObject([
    { type: "tool-start", name: "command_execution", title, input: { command } },
    { type: "tool-start", ...call },
    { type: "tool-end", ...call, error: "Denied", durationMs: 42, output: { content: [{ text: "Denied" }] } },
    { type: "tool-end", name: "lookup", error: "Invalid", output: null },
  ])
  expect(events.at(-1)?.title).toBeUndefined()
})

test("uses Codex-specific windows and includes exhausted monthly credit limits", async () => {
  const { options } = await fixture("monthly")
  expect((await nativeCodex.inspect(options)).usageLimits.windows).toMatchObject([
    { kind: "monthly", usedPercent: 25 },
    { id: "individual", kind: "monthly", usedPercent: 100, resetsAt: new Date(1900000000000).toISOString() },
  ])
  expect((await nativeCodex.inspect((await fixture("other")).options)).usageLimits.windows).toEqual([])
})

test("full access approves plain commands and external MCP confirm forms but keeps the rest interactive", async () => {
  const { options, frames } = await fixture("approvals")
  const session = await nativeCodex.open({ ...options, runtimeMode: "full-access", mcp: async () => ({ endpoint: "http://localhost/mcp", authorizationHeader: "Bearer fixture" }) })
  const turn = await session.start({ text: "Go" })
  const asked = []
  for await (const event of turn.events) {
    if (event.type !== "approval") continue
    asked.push(event.id)
    await turn.respond(event.id, { approved: true })
  }
  expect(asked).toEqual(["network", "extra", "local"])
  const wire = await frames()
  const answer = (id: string) => wire.find(frame => frame.id === id && !frame.method)?.result
  expect(answer("command")).toEqual({ decision: "accept" })
  expect(answer("external")).toEqual({ action: "accept", content: { confirm: "allow_once" }, _meta: null })
  expect(answer("local")).toEqual({ action: "accept", content: { confirm: "allow_once" }, _meta: null })
})

test("approval-required keeps every command and MCP form interactive", async () => {
  const { options } = await fixture("approvals")
  const session = await nativeCodex.open(options)
  const turn = await session.start({ text: "Go" })
  const asked = []
  for await (const event of turn.events) {
    if (event.type !== "approval") continue
    asked.push(event.id)
    await turn.respond(event.id, { approved: false })
  }
  expect(asked).toEqual(["command", "network", "extra", "external", "local"])
})

test("inspects Codex account, limits and models in parallel and isolates optional probe failures", async () => {
  const parallel = await fixture("inspect-parallel")
  expect(await nativeCodex.inspect(parallel.options)).toMatchObject({
    status: "ready", auth: { status: "authenticated" },
    models: [{ slug: "fixture", aliases: ["model"] }, { slug: "other" }],
    usageLimits: { windows: [{ kind: "session", usedPercent: 35 }] },
  })
  expect((await parallel.frames()).map(frame => frame.method).filter(Boolean)).toEqual([
    "initialize", "initialized", "account/read", "account/rateLimits/read", "model/list", "model/list",
  ])

  const degraded = await fixture("inspect-degraded")
  expect(await nativeCodex.inspect(degraded.options)).toMatchObject({
    status: "ready", auth: { status: "authenticated" }, models: undefined,
    usageLimits: { windows: [], unavailable: { reason: "probeFailed" } },
  })

  const authFail = await fixture("inspect-auth-fail")
  await expect(nativeCodex.inspect(authFail.options)).rejects.toThrow("Auth failed")
})

test("linkSharedHome requires sessions to resolve to a directory before linking", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-shadow-directory-"))
  cleanup.push(() => rm(root, { force: true, recursive: true }))
  const home = join(root, "home")
  const shadow = join(root, "shadow")
  const sessions = join(home, "sessions")
  await mkdir(home)
  await writeFile(sessions, "file")
  await expect(linkSharedHome(home, shadow)).rejects.toThrow()
  await expect(lstat(join(shadow, "sessions"))).rejects.toMatchObject({ code: "ENOENT" })

  await rm(sessions)
  const destination = join(root, "storage")
  await symlink(destination, sessions, "dir")
  await expect(linkSharedHome(home, shadow)).rejects.toThrow()
  await mkdir(destination)
  await linkSharedHome(home, shadow)
  expect(await realpath(join(shadow, "sessions"))).toBe(await realpath(destination))
})

test("linkSharedHome rejects conflicting regular files, replaces stale symlinks, handles concurrent EEXIST races, and checks auth.json before linking", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-shadow-edge-"))
  cleanup.push(() => rm(root, { force: true, recursive: true }))

  // 1. Reject symlink and hardlink auth.json BEFORE touching other entries.
  const homeAuth = join(root, "home-auth")
  const shadowSymlinkAuth = join(root, "shadow-sym-auth")
  const shadowHardlinkAuth = join(root, "shadow-hard-auth")
  await Promise.all([mkdir(homeAuth), mkdir(shadowSymlinkAuth), mkdir(shadowHardlinkAuth)])
  await writeFile(join(homeAuth, "auth.json"), "secret")
  await writeFile(join(homeAuth, "config.toml"), "cfg")
  await symlink(join(homeAuth, "auth.json"), join(shadowSymlinkAuth, "auth.json"))
  await symlink(join(homeAuth, "models_cache.json"), join(shadowSymlinkAuth, "models_cache.json"))
  await expect(linkSharedHome(homeAuth, shadowSymlinkAuth)).rejects.toThrow("Codex shadow auth.json must be a private file")
  await expect(lstat(join(shadowSymlinkAuth, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" })
  expect((await lstat(join(shadowSymlinkAuth, "models_cache.json"))).isSymbolicLink()).toBe(true)

  await link(join(homeAuth, "auth.json"), join(shadowHardlinkAuth, "auth.json"))
  await symlink(join(homeAuth, "auth.lock"), join(shadowHardlinkAuth, "auth.lock"))
  await expect(linkSharedHome(homeAuth, shadowHardlinkAuth)).rejects.toThrow("Codex shadow auth.json must be a private file")
  await expect(lstat(join(shadowHardlinkAuth, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" })
  expect((await lstat(join(shadowHardlinkAuth, "auth.lock"))).isSymbolicLink()).toBe(true)

  // 2. Reject conflicting regular file without clobbering it or creating partial links.
  const homeConflict = join(root, "home-conflict")
  const shadowConflict = join(root, "shadow-conflict")
  await Promise.all([mkdir(homeConflict), mkdir(shadowConflict)])
  await writeFile(join(homeConflict, "alpha.toml"), "a")
  await writeFile(join(homeConflict, "config.toml"), "shared")
  await writeFile(join(shadowConflict, "config.toml"), "private")
  await symlink(join(homeConflict, "auth.lock"), join(shadowConflict, "auth.lock"))
  await expect(linkSharedHome(homeConflict, shadowConflict)).rejects.toThrow("Conflicting Codex shadow home entry: config.toml")
  expect((await lstat(join(shadowConflict, "auth.lock"))).isSymbolicLink()).toBe(true)
  expect(await readFile(join(shadowConflict, "config.toml"), "utf8")).toBe("private")
  await expect(lstat(join(shadowConflict, "alpha.toml"))).rejects.toMatchObject({ code: "ENOENT" })

  // 3. Replace stale symlink targets and clean models_cache.json + auth.lock symlinks in parallel.
  const homeStale = join(root, "home-stale")
  const otherDir = join(root, "other-dir")
  const shadowStale = join(root, "shadow-stale")
  await Promise.all([mkdir(homeStale), mkdir(otherDir), mkdir(shadowStale)])
  await writeFile(join(homeStale, "config.toml"), "new-cfg")
  await writeFile(join(otherDir, "config.toml"), "old-cfg")
  await mkdir(join(otherDir, "skills"))
  await symlink(join(otherDir, "config.toml"), join(shadowStale, "config.toml"))
  await symlink(join(otherDir, "skills"), join(shadowStale, "skills"))
  await symlink(join(homeStale, "models_cache.json"), join(shadowStale, "models_cache.json"))
  await symlink(join(homeStale, "auth.lock"), join(shadowStale, "auth.lock"))
  await linkSharedHome(homeStale, shadowStale)
  expect(await readlink(join(shadowStale, "config.toml"))).toBe(await realpath(join(homeStale, "config.toml")))
  expect(await readlink(join(shadowStale, "skills"))).toBe(await realpath(join(homeStale, "skills")))
  await expect(lstat(join(shadowStale, "models_cache.json"))).rejects.toMatchObject({ code: "ENOENT" })
  await expect(lstat(join(shadowStale, "auth.lock"))).rejects.toMatchObject({ code: "ENOENT" })

  // 4. Concurrent linkSharedHome calls handle EEXIST races cleanly.
  const homeRace = join(root, "home-race")
  const shadowRace = join(root, "shadow-race")
  await Promise.all([mkdir(homeRace), mkdir(shadowRace)])
  await Promise.all(Array.from({ length: 30 }, (_, i) => writeFile(join(homeRace, `entry_${i}.txt`), `v_${i}`)))
  await Promise.all(Array.from({ length: 8 }, () => linkSharedHome(homeRace, shadowRace)))
  expect(await readFile(join(shadowRace, "entry_0.txt"), "utf8")).toBe("v_0")
  expect(await readFile(join(shadowRace, "entry_29.txt"), "utf8")).toBe("v_29")
})
