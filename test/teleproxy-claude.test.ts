import assert from "node:assert/strict"
import { spawn, type StdioOptions } from "node:child_process"
import { once } from "node:events"
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import test, { after, before, describe, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import * as v from "valibot"
import { TeleproxyReport } from "../shared/teleproxy.ts"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { quotaReport } from "../cli/src/teleproxy.mjs"

const cli = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))

test("copied login commands verify the primary and respect native read-only mode", async t => {
  const home = mkdtempSync(join(tmpdir(), "primary-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_HOME: home, TELEPROXY_POOL_DIR: join(home, "accounts"), TELEPROXY_POOL_READ_ONLY: "1" }
  writeFileSync(join(home, "config.json"), JSON.stringify({ server: "https://everyplace.example", token: "test", machineId: "mc_a" }))
  t.mock.method(globalThis, "fetch", async () => Response.json({ machineId: "mc_a" }))
  const login = (id: string) => main(["teleproxy", "login", "claude", "--machine", id], { env })
  await assert.rejects(login("mc_b"), /primary server/)
  await assert.rejects(login("mc_a"), /Read-only pool/)
  assert.equal(existsSync(env.TELEPROXY_POOL_DIR), false)
})

async function spawnAsync(command: string, args: string[], options: { env?: NodeJS.ProcessEnv, input?: string, stdio?: StdioOptions } = {}) {
  const child = spawn(command, args, { env: options.env, stdio: options.stdio ?? ["pipe", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", chunk => { stdout += chunk })
  child.stderr?.on("data", chunk => { stderr += chunk })
  if (options.input !== undefined) child.stdin?.end(options.input)
  else if (!options.stdio) child.stdin?.end()
  const [status] = await once(child, "close")
  return { status, stdout, stderr }
}

function initPoolEnv(root: string) {
  const env = {
    PATH: root + ":" + process.env.PATH, HOME: root, TELEPROXY_POOL_DIR: join(root, "accounts"), CLI: cli,
    ANTHROPIC_BASE_URL: "proxy", ANTHROPIC_API_KEY: "billing", ANTHROPIC_AUTH_TOKEN: "bearer",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "subscription", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh",
    TELEPROXY_CLIENT_TOKEN: "local",
  }
  writeFileSync(join(root, "claude"), `#!/usr/bin/env node
const { CLAUDE_CONFIG_DIR: home, ...env } = process.env
if (Object.keys(env).some(k => /^(ANTHROPIC_|TELEPROXY_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH)/.test(k))) process.exit(9)
const args = process.argv.slice(2)
if (args[0] === "auth") {
  if (process.cwd() !== home || !["auth login --claudeai", "auth logout"].includes(args.join(" "))) process.exit(8)
  process.exit(env.AUTH_FAIL ? 7 : 0)
}
if (args.length === 1 && args[0] === "--version") {
  console.log((env.CLAUDE_VERSION ?? "2.1.302") + " (Claude Code)")
  process.exit(0)
}
if (env.HOOK_INPUT) {
  const { readFileSync } = require("node:fs")
  const sources = [JSON.parse(readFileSync(home + "/settings.json", "utf8"))]
  const index = args.lastIndexOf("--plugin-dir")
  if (index >= 0) sources.push(JSON.parse(readFileSync(args[index + 1] + "/hooks/hooks.json", "utf8")))
  const event = JSON.parse(env.HOOK_INPUT)
  for (const { hooks } of sources)
    for (const group of hooks?.[event.hook_event_name] ?? [])
      for (const hook of group.hooks) require("node:child_process").execSync(hook.command, { input: env.HOOK_INPUT })
}
if (env.AUTO_TEST) {
  const fs = require("node:fs")
  const { join, basename } = require("node:path")
  const id = env.AUTO_TEST
  const profile = basename(home)
  const folder = join(home, "projects", "test")
  const resume = args.indexOf("--resume")
  const settings = JSON.parse(fs.readFileSync(join(home, "settings.json"), "utf8"))
  if (resume === -1) {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(join(folder, id + ".jsonl"), "history")
  } else {
    if (args.some(arg => arg.startsWith("--session-id")) || env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN !== "1") process.exit(8)
    if (fs.readFileSync(args[resume + 1], "utf8") !== "history") process.exit(9)
    if (env.EXPECT_MODEL && !args.includes("--model=" + env.EXPECT_MODEL)) process.exit(10)
  }
  if (process.stdin.isTTY) {
    if (resume !== -1) {
      console.log("continued on " + profile)
      process.exit(0)
    }
    const extra = args.indexOf("--settings")
    const hooks = { ...settings.hooks, ...(extra >= 0 ? JSON.parse(args[extra + 1]).hooks : {}) }
    for (const name of ["SessionStart", "UserPromptSubmit", "StopFailure"]) {
      if (!hooks[name]) continue
      const input = JSON.stringify({ hook_event_name: name, prompt_id: "turn", error: "rate_limit", session_id: id, cwd: process.cwd() })
      require("node:child_process").execSync(hooks[name][0].hooks[0].command, { input })
    }
    setTimeout(() => process.exit(7), 4000)
  } else {
    const send = frame => console.log(JSON.stringify({ session_id: id, ...frame }))
    const success = result => send({type: "result", result, profile})
    const limit = () => {
      if (env.FABLE_LIMIT) send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day_overage_included" } })
      send({ type: "assistant", error: "rate_limit" })
      send({ type: "result", is_error: true, api_error_status: 429, num_turns: 1 })
    }
    if (resume !== -1 && env.TASK_NOTIFICATION) send({ type: "command_lifecycle", state: "started" })
    let initialized = false
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const frame = JSON.parse(line)
      if (frame.type === "control_request") {
        if (frame.request.subtype === "initialize") initialized = true
        if (resume !== -1 && initialized && frame.request.subtype === "mcp_set_servers" && args.includes("--enable-auth-status"))
          send({ type: "auth_status", isAuthenticating: false, output: [] })
        const errors = frame.request.subtype === "mcp_set_servers" && env.MCP_RESTORE_ERRORS
          ? { offline: "Already unavailable", ...(resume !== -1 && env.MCP_RESTORE_ERRORS !== "existing" ? { ready: "Restore failed" } : {}) }
          : undefined
        if (resume !== -1 && initialized && frame.request.subtype === "mcp_set_servers" && env.MCP_RESTORE_ERRORS === "late") {
          success("continued before restore")
          setTimeout(() => send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { errors } } }), 30)
          return
        }
        send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { errors } } })
        if (resume !== -1 && initialized && frame.request.subtype === "mcp_set_servers") success("continued")
      } else if (frame.type === "control_response") {
        limit()
      } else if (frame.message.content === "hook") {
        send({ type: "control_request", request_id: "hook", request: {
          subtype: "hook_callback", input: { hook_event_name: "UserPromptSubmit" },
        } })
      } else if (frame.message.content === "model limit") {
        send({ type: "system", subtype: "init", model: "claude-opus-4-6" })
        send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day_opus" } })
        limit()
      } else if (frame.message.content === "blocked") {
        limit()
      } else if (frame.message.content === "background") {
        send({ type: "assistant", message: { content: [{ type: "tool_use" }] } })
        if (env.TASK_NOTIFICATION === "after") success("started")
        send({ type: "system", subtype: "task_notification", task_id: "task", status: "completed" })
        if (env.TASK_NOTIFICATION === "before") success("started")
        if (env.TASK_NOTIFICATION !== "during") send({ type: "system", subtype: "init" })
        limit()
      } else if (frame.message.content === "tool") {
        send({ type: "assistant", message: { content: [{ type: "tool_use" }] } })
        limit()
      } else success(frame.message.content)
    })
  }
} else if (env.LIVE_SDK) {
  process.stdin.on("data", chunk => process.stdout.write(chunk))
} else if (env.CLI_OUTPUT) {
  process.stdout.write(env.CLI_OUTPUT)
  process.exitCode = 1
} else {
  const stdin = require("node:fs").readFileSync(0, "utf8")
  console.log(JSON.stringify({ args, home, stdin }))
  process.exitCode = 3
}
`, { mode: 0o700 })
  const run = (...args: string[]) => spawnAsync(process.execPath, [cli, "teleproxy", ...args], { env })
  const auth = (action: string, name: string, fail = false) => spawnAsync("script", [
    "-qec", 'node "$CLI" teleproxy "$ACTION" claude "$PROFILE"', "/dev/null",
  ], { env: { ...env, ACTION: action, PROFILE: name, AUTH_FAIL: fail ? "1" : "" } })
  return { root, dir: env.TELEPROXY_POOL_DIR, env, run, auth }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "Claude's pool-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return initPoolEnv(root)
}

const quoteShell = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'"
let templateRoot: string | undefined
let template2: string | undefined
let template3: string | undefined

function seedPool(root: string, dir: string, accounts: 2 | 3) {
  const names = accounts === 3 ? ["one", "two", "zeta"] : ["one", "two"]
  cpSync(accounts === 3 ? template3! : template2!, dir, { recursive: true, verbatimSymlinks: true })
  chmodSync(dir, 0o700)
  chmodSync(join(dir, "claude"), 0o700)
  chmodSync(join(dir, "claude", "auto.mjs"), 0o700)
  const sharedProjects = join(root, ".claude", "projects")
  mkdirSync(sharedProjects, { recursive: true, mode: 0o700 })
  for (const name of names) {
    const home = join(dir, "claude", name)
    const executable = join(home, "launch.mjs")
    chmodSync(home, 0o700)
    chmodSync(executable, 0o700)
    const settingsPath = join(home, "settings.json")
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
    settings.statusLine = { type: "command", command: quoteShell(executable) + " --teleproxy-status-line" }
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 })
    chmodSync(settingsPath, 0o600)
    rmSync(join(home, "projects"), { force: true })
    symlinkSync(sharedProjects, join(home, "projects"))
  }
}

async function rotation(t: TestContext, prepare?: (dir: string) => void, accounts: 2 | 3 = 2) {
  const { root, dir, env, auth, run } = fixture(t)
  seedPool(root, dir, accounts)
  const launcher = join(dir, "claude", "auto.mjs")
  assert.ok(existsSync(launcher), "sign-in installs the shared launcher")
  assert.equal(statSync(launcher).mode & 0o777, 0o700)
  writeFileSync(launcher, "old launcher")
  prepare?.(dir)
  const installed = await run("claude", "--launcher")
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(installed.stdout.trim(), launcher)
  const { control } = await import(new URL("../packages/teleproxy/src/control.ts", import.meta.url).href)
  const { Router } = await import(new URL("../packages/teleproxy/src/routing.ts", import.meta.url).href)
  const start = async () => {
    const server = control({ dir, env: {}, router: new Router() })
    await once(server, "listening")
    t.after(() => server.close())
    return server
  }
  const server = await start()
  const launch = async (args: string[], { event, fromCli, outputText, forwarded = args }: {
    event?: object, fromCli?: boolean, outputText?: string, forwarded?: string[]
  } = {}) => {
    const child = spawn(fromCli ? process.execPath : launcher, fromCli ? [cli, "teleproxy", "claude", ...args] : args,
      { env: { ...env, HOOK_INPUT: JSON.stringify(event), CLI_OUTPUT: outputText }, cwd: dir })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    child.stdin.end("private prompt")
    const [exit] = await once(child, "close")
    if (outputText) {
      assert.equal(exit, 1)
      assert.equal(stdout, outputText)
      return ""
    }
    if (exit !== 3) throw new Error(stderr)
    const output = JSON.parse(stdout)
    assert.equal(output.stdin, "private prompt")
    assert.deepEqual(output.args, forwarded)
    return basename(output.home)
  }
  return { dir, launch, auth, server, start, env, launcher }
}

describe("teleproxy claude", { concurrency: 6 }, () => {
before(async () => {
  if (process.platform !== "linux") return
  templateRoot = mkdtempSync(join(tmpdir(), "Claude's tpl-"))
  const { dir, auth } = initPoolEnv(templateRoot)
  for (const name of ["one", "two"]) assert.equal((await auth("login", name)).status, 0)
  template2 = join(templateRoot, "tpl2")
  cpSync(dir, template2, { recursive: true, verbatimSymlinks: true })
  assert.equal((await auth("login", "zeta")).status, 0)
  template3 = dir
})

after(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true })
})

test("linked Claude settings stay untouched while automatic launches report ownership and limits", { skip: process.platform !== "linux" }, async t => {
  const linked = (dir: string) => join(dir, "claude", "one", "settings.json")
  const original = '{"forceLoginMethod":"claudeai"}\n'
  const { dir, launch } = await rotation(t, dir => {
    const shared = join(dir, "shared-settings.json")
    writeFileSync(shared, original, { mode: 0o400 })
    rmSync(linked(dir))
    symlinkSync(shared, linked(dir))
  })
  const session = crypto.randomUUID()
  const override = join(dir, "override.json")
  writeFileSync(override, '{"language":"english"}')
  const plugin = ["--plugin-dir", join(dir, "claude", "one", "rotation-plugin")]
  assert.equal(await launch(["--settings=" + override, "--", "prompt"], {
    event: { hook_event_name: "SessionStart", session_id: session, cwd: dir },
    forwarded: ["--settings=" + override, ...plugin, "--", "prompt"],
  }), "one")
  const resume = ["--resume", session]
  assert.equal(await launch(resume, {
    event: { hook_event_name: "StopFailure", error: "rate_limit" },
    forwarded: [...resume, ...plugin],
  }), "one")
  await assert.rejects(launch(resume), /no available quota/)
  assert.equal(await launch([]), "two")
  assert.ok(lstatSync(linked(dir)).isSymbolicLink())
  assert.equal(readFileSync(linked(dir), "utf8"), original)
  assert.equal(readFileSync(override, "utf8"), '{"language":"english"}')
})

test("a Claude account choice that cannot be read is named on stderr, and Claude still starts", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async t => {
  const { dir, env, launcher } = await rotation(t)
  const file = join(dir, "selection.json")
  const start = async () => {
    const { status, stdout, stderr } = await spawnAsync(launcher, ["--help"], { env, input: "" })
    assert.equal(status, 3, stderr)
    assert.deepEqual(JSON.parse(stdout).args, ["--help"])
    return stderr
  }
  assert.equal(await start(), "")
  writeFileSync(file, "{")
  assert.equal(await start(), "")
  chmodSync(file, 0)
  assert.equal(await start(), `Could not read ${file}, so Claude ignores any account chosen there and uses automatic account rotation. Check the file's permissions.\n`)
})

test("one Claude launcher rotates fresh CLI and SDK work and keeps session ownership across restarts", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, auth, server, start } = await rotation(t)
  const session = crypto.randomUUID()
  const assigned = crypto.randomUUID()
  const first = await launch(["-p", "--session-id", session], { fromCli: true })
  assert.equal(await launch(["--help"]), first)
  const second = await launch(["--output-format", "stream-json"], { event: { hook_event_name: "SessionStart", session_id: assigned, cwd: dir } })
  assert.notEqual(first, second)
  assert.equal(await launch(["-p"]), first)
  await new Promise<void>(resolve => server.close(resolve))
  await start()
  assert.equal(await launch(["--resume=" + session]), first)
  assert.equal(await launch(["-p", "--continue"]), second)
  assert.equal(await launch(["-r", assigned]), second)
  await assert.rejects(launch(["--resume", crypto.randomUUID()]), /owns this session/)
  assert.equal((await auth("logout", second)).status, 0)
  assert.equal((await auth("login", second)).status, 0)
  await assert.rejects(launch(["--resume", assigned]), /owns this session/)
  const file = join(dir, "claude-rotation.db")
  assert.equal(statSync(file).mode & 0o777, 0o600)
  for (const secret of [session, assigned, dir, "private prompt"]) assert.equal(readFileSync(file).includes(secret), false)
})

test("Claude resumes the same transcript on a second profile after a limit and stays there", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, server, start } = await rotation(t)
  const id = crypto.randomUUID()
  const event = { hook_event_name: "SessionStart", session_id: id, cwd: dir }
  const first = await launch(["--session-id", id], { event })
  const folder = join(dir, "claude", first, "projects", "project")
  mkdirSync(folder, { recursive: true })
  const transcript = join(folder, id + ".jsonl")
  writeFileSync(transcript, "private history", { mode: 0o600 })
  const quota = join(dir, "claude", first, "everyplace-quota.json")
  writeFileSync(quota, JSON.stringify({ checked: Date.now(), session: { left: 0, renews: Date.now() + 3600000 } }))
  const forwarded = ["--resume", transcript]
  const second = await launch(["--continue"], { event, forwarded })
  assert.notEqual(first, second)
  rmSync(quota)
  await new Promise<void>(resolve => server.close(resolve))
  await start()
  assert.equal(await launch(["-p", "--resume=" + id, "next"], { forwarded: ["-p", ...forwarded, "next"], fromCli: true }), second)
  assert.equal(await launch(["-r", id], { event: { hook_event_name: "StopFailure", error: "rate_limit" }, forwarded }), second)
  assert.equal(await launch(["-p", "-c"], { forwarded: ["-p", ...forwarded] }), first)
  assert.equal(readFileSync(transcript, "utf8"), "private history")
  const data = readFileSync(join(dir, "claude-rotation.db"))
  for (const secret of [id, dir, "private history"]) assert.equal(data.includes(secret), false)
})

test("Claude replaces a signed-out handoff profile but still requires the original registration", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, auth, server, start } = await rotation(t)
  const id = crypto.randomUUID()
  const first = await launch(["--session-id", id], { event: { hook_event_name: "StopFailure", error: "rate_limit" } })
  const folder = join(dir, "claude", first, "projects", "project")
  mkdirSync(folder, { recursive: true })
  const transcript = join(folder, id + ".jsonl")
  writeFileSync(transcript, "private history", { mode: 0o600 })
  const args = ["--resume", id], forwarded = ["--resume", transcript]
  const second = await launch(args, { forwarded })
  assert.notEqual(first, second)
  assert.equal((await auth("login", "three")).status, 0)
  assert.equal((await auth("logout", second)).status, 0)
  assert.equal(await launch(args, { forwarded }), "three")
  await new Promise<void>(resolve => server.close(resolve))
  await start()
  assert.equal(await launch(args, { forwarded }), "three")
  assert.equal(readFileSync(transcript, "utf8"), "private history")
  assert.equal((await auth("logout", first)).status, 0)
  await assert.rejects(launch(args), /owns this session/)
})

test("Claude refuses a handoff without a unique local transcript or a compatible version", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, env } = await rotation(t)
  const id = crypto.randomUUID()
  const first = await launch(["--session-id", id], { event: { hook_event_name: "StopFailure", error: "rate_limit" } })
  const projects = join(dir, "claude", first, "projects")
  const file = (name: string) => join(projects, name, id + ".jsonl")
  for (const name of ["a", "b"]) mkdirSync(join(projects, name), { recursive: true })
  symlinkSync(join(dir, "claude", first, "settings.json"), file("a"))
  await assert.rejects(launch(["--resume", id]), /no available quota/)
  rmSync(file("a"))
  for (const name of ["a", "b"]) writeFileSync(file(name), "private history", { mode: 0o600 })
  await assert.rejects(launch(["--resume", id]), /no available quota/)
  rmSync(file("b"))
  await assert.rejects(launch(["-p", "--no-session-persistence", "--resume", id]), /no available quota/)
  Object.assign(env, { CLAUDE_VERSION: "2.1.100" })
  await assert.rejects(launch(["--resume", id]), /requires Claude Code 2\.1\.302 or newer/)
  Object.assign(env, { CLAUDE_VERSION: "2.1.302" })
  assert.notEqual(await launch(["--resume", id], { forwarded: ["--resume", file("a")] }), first)
})

test("the interactive launcher continues a rejected prompt on a second profile without keyboard input", { skip: process.platform !== "linux" }, async t => {
  const { dir, launcher, env } = await rotation(t)
  const child = spawn("script", ["-qec", '"$LAUNCHER"', "/dev/null"], {
    cwd: dir, env: { ...env, LAUNCHER: launcher, AUTO_TEST: crypto.randomUUID() }, timeout: 10000,
  })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stdin.end()
  const [code] = await once(child, "close")
  assert.equal(code, 0, output)
  assert.match(output, /continued on two/)
})

async function sdkFixture(t: TestContext, overrides: Record<string, string> = {}, flags: string[] = [], blockedModels: string[] = []) {
  const { dir, launcher, env } = await rotation(t, undefined, 3)
  if (blockedModels.length) {
    const checked = Date.now()
    for (const [index, name] of ["one", "two", "zeta"].entries()) {
      const renews = checked + (index + 1) * 3600_000
      const week = { left: 100, renews }
      const models = blockedModels.includes(name) ? { opus: { left: 0, renews } } : {}
      writeFileSync(join(dir, "claude", name, "everyplace-quota.json"), JSON.stringify({ checked, week, models }))
    }
  }
  const id = crypto.randomUUID()
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--session-id=" + id, ...flags]
  const child = spawn(launcher, args, { env: { ...env, ...overrides, AUTO_TEST: id }, cwd: dir, timeout: 10000 })
  const closed = once(child, "close")
  t.after(() => child.kill())
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const receive = async () => {
    const response = await lines.next()
    assert.equal(response.done, false)
    const frame = JSON.parse(response.value)
    assert.equal(frame.session_id, id)
    return frame
  }
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + "\n")
  for (const subtype of ["initialize", "mcp_set_servers"]) {
    send({ type: "control_request", request_id: subtype, request: { subtype } })
    assert.equal((await receive()).response.request_id, subtype)
  }
  const prompt = (content: string) => send({ type: "user", message: { role: "user", content } })
  return { dir, child, closed, receive, lines, prompt, send, stderr: () => stderr }
}

test("one SDK query continues after a no-op prompt hook and stops after tool use", { skip: process.platform !== "linux" }, async t => {
  const { closed, receive, prompt, send } = await sdkFixture(t, { MCP_RESTORE_ERRORS: "existing" })
  prompt("first")
  assert.equal((await receive()).profile, "one")
  prompt("hook")
  assert.equal((await receive()).request_id, "hook")
  send({ type: "control_response", response: { request_id: "hook", subtype: "success", response: {} } })
  const resumed = await receive()
  assert.equal(resumed.result, "continued")
  assert.equal(resumed.profile, "two")
  prompt("next")
  assert.equal((await receive()).result, "next")
  prompt("tool")
  assert.equal((await receive()).message.content[0].type, "tool_use")
  assert.equal((await receive()).error, "rate_limit")
  assert.equal((await receive()).api_error_status, 429)
  assert.deepEqual(await closed, [0, null])
})

for (const timing of ["before", "after"]) {
  test(`SDK handoff resumes a task notified ${timing} the previous result`, { skip: process.platform !== "linux" }, async t => {
    const { child, closed, receive, prompt } = await sdkFixture(t, { TASK_NOTIFICATION: timing })
    prompt("background")
    assert.equal((await receive()).message.content[0].type, "tool_use")
    if (timing === "after") assert.equal((await receive()).result, "started")
    assert.equal((await receive()).subtype, "task_notification")
    if (timing === "before") assert.equal((await receive()).result, "started")
    assert.equal((await receive()).subtype, "init")
    assert.equal((await receive()).type, "command_lifecycle")
    const resumed = await receive()
    assert.equal(resumed.result, "continued")
    assert.equal(resumed.profile, "two")
    child.stdin.end()
    assert.deepEqual(await closed, [0, null])
  })
}

test("a task notification cannot restart a turn that already used a tool", { skip: process.platform !== "linux" }, async t => {
  const { closed, receive, prompt } = await sdkFixture(t, { TASK_NOTIFICATION: "during" })
  prompt("background")
  assert.equal((await receive()).message.content[0].type, "tool_use")
  assert.equal((await receive()).subtype, "task_notification")
  assert.equal((await receive()).error, "rate_limit")
  assert.equal((await receive()).api_error_status, 429)
  assert.deepEqual(await closed, [0, null])
})

function exhaustFable(dir: string, names: string[], appliesTo: string) {
  const checked = Date.now()
  const models = { fable: { left: 0, renews: checked + 3600_000 } }
  for (const name of names)
    writeFileSync(join(dir, "claude", name, "everyplace-quota.json"), JSON.stringify({ checked, models }))
  writeFileSync(join(dir, "claude-fallback.json"), JSON.stringify({ appliesTo, remainingPercent: 0 }))
}

test("Fable fallback changes only the model on new and resumed CLI launches", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch } = await rotation(t)
  const id = crypto.randomUUID()
  assert.equal(await launch(["--model", "fable", "--session-id", id]), "one")
  exhaustFable(dir, ["one", "two"], "cli")
  const flags = ["--effort", "max", "--", "--model", "fable"]
  assert.equal(await launch(["--resume", id, "--model", "fable", ...flags], {
    forwarded: ["--resume", id, "--model", "claude-sonnet-5-5", ...flags],
  }), "one")
  assert.equal(await launch(["--model=claude-fable-5-2", "-p"], {
    forwarded: ["--model=claude-sonnet-5-5", "-p"], fromCli: true,
  }), "two")
  rmSync(join(dir, "claude-fallback.json"))
  await assert.rejects(launch(["--resume", id, "--model", "fable"]), /out of quota for fable.*Opus, Sonnet, and Haiku still have quota/)
})

for (const turn of ["blocked", "tool"]) {
  test(`SDK Fable limit after ${turn} respects the replay guard`, { skip: process.platform !== "linux" }, async t => {
    const { dir, child, closed, receive, prompt } = await sdkFixture(t,
      { EXPECT_MODEL: "claude-sonnet-5-5", FABLE_LIMIT: "1" }, ["--model=claude-fable-5-2"])
    exhaustFable(dir, ["two", "zeta"], "sdk")
    prompt(turn)
    if (turn === "tool") {
      assert.equal((await receive()).message.content[0].type, "tool_use")
      assert.equal((await receive()).type, "rate_limit_event")
      assert.equal((await receive()).error, "rate_limit")
      assert.equal((await receive()).api_error_status, 429)
    } else {
      const resumed = await receive()
      assert.equal(resumed.result, "continued")
      assert.equal(resumed.profile, "one")
    }
    child.stdin.end()
    assert.deepEqual(await closed, [0, null])
  })
}

test("an SDK handoff applies the ordered destination to the resumed command", { skip: process.platform !== "linux" }, async t => {
  const { dir, child, closed, receive, prompt, stderr } = await sdkFixture(t,
    { EXPECT_MODEL: "claude-haiku-5-5" }, ["--model=opus"], ["two", "zeta"])
  writeFileSync(join(dir, "claude-fallback.json"), JSON.stringify([
    { from: "opus", to: "sonnet", appliesTo: "cli", remainingPercent: 0 },
    { from: "opus", to: "haiku", appliesTo: "sdk", remainingPercent: 0 },
  ]))
  prompt("model limit")
  assert.equal((await receive()).model, "claude-opus-4-6")
  assert.equal((await receive()).result, "continued")
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
  assert.match(stderr(), /switched to claude-haiku-5-5/)
})

test("SDK handoff keeps the model from init when no model flag was passed", { skip: process.platform !== "linux" }, async t => {
  const { child, closed, receive, prompt } = await sdkFixture(t, {}, [], ["two"])
  prompt("model limit")
  assert.equal((await receive()).model, "claude-opus-4-6")
  const resumed = await receive()
  assert.equal(resumed.result, "continued")
  assert.equal(resumed.profile, "zeta")
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
})

test("SDK handoff skips profiles with no capacity for the explicit model", { skip: process.platform !== "linux" }, async t => {
  const model = "claude-opus-4-6"
  const { child, closed, receive, prompt } = await sdkFixture(t, { EXPECT_MODEL: model }, ["--model=" + model], ["two"])
  prompt("first")
  assert.equal((await receive()).profile, "one")
  prompt("blocked")
  const resumed = await receive()
  assert.equal(resumed.result, "continued")
  assert.equal(resumed.profile, "zeta")
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
})

test("SDK handoff leaves the original rate-limit response when no profile can serve the explicit model", { skip: process.platform !== "linux" }, async t => {
  const { child, closed, receive, prompt } = await sdkFixture(t, {}, ["--model=opus"], ["two", "zeta"])
  prompt("blocked")
  assert.equal((await receive()).error, "rate_limit")
  assert.equal((await receive()).api_error_status, 429)
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
})

test("SDK continuation stops when a prompt hook adds context", { skip: process.platform !== "linux" }, async t => {
  const { closed, receive, prompt, send } = await sdkFixture(t)
  prompt("hook")
  assert.equal((await receive()).request_id, "hook")
  send({ type: "control_response", response: { request_id: "hook", subtype: "success", response: {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Keep this context" },
  } } })
  assert.equal((await receive()).error, "rate_limit")
  assert.equal((await receive()).api_error_status, 429)
  assert.deepEqual(await closed, [0, null])
})

test("SDK continuation forwards auth status during MCP restore", { skip: process.platform !== "linux" }, async t => {
  const { child, closed, receive, prompt } = await sdkFixture(t, {}, ["--enable-auth-status"])
  prompt("blocked")
  assert.equal((await receive()).type, "auth_status")
  const resumed = await receive()
  assert.equal(resumed.result, "continued")
  assert.equal(resumed.profile, "two")
  child.stdin.end()
  assert.deepEqual(await closed, [0, null])
})

for (const [mode, reason] of [
  ["new", /could not restore the SDK MCP configuration/],
  ["late", /resumed the SDK turn before restoring its configuration/],
] as const) {
  test(`SDK continuation returns the original quota failure on ${mode} MCP restore failure`, { skip: process.platform !== "linux" }, async t => {
    const { closed, lines, receive, prompt, stderr } = await sdkFixture(t, { MCP_RESTORE_ERRORS: mode })
    prompt("blocked")
    assert.equal((await receive()).error, "rate_limit")
    assert.equal((await receive()).api_error_status, 429)
    assert.deepEqual(await closed, [1, null])
    assert.match(stderr(), reason)
    assert.equal((await lines.next()).done, true)
  })
}

test("an open SDK stream releases a limited profile only after the terminal result", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, launcher, env } = await rotation(t)
  const id = crypto.randomUUID()
  const first = await launch(["--session-id", id])
  const folder = join(dir, "claude", first, "projects", "test")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, id + ".jsonl")
  writeFileSync(file, "private history", { mode: 0o600 })
  const child = spawn(launcher, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--resume", id],
    { env: { ...env, LIVE_SDK: "1" }, cwd: dir, timeout: 5000 })
  const closed = once(child, "close")
  t.after(() => child.kill())
  const send = async (frame: object) => {
    const line = JSON.stringify({ ...frame, session_id: id }) + "\n"
    child.stdin.write(line)
    const [chunk] = await once(child.stdout, "data")
    assert.equal(chunk.toString(), line)
  }
  await send({ type: "result", is_error: true, api_error_status: 403 })
  await send({ type: "result", is_error: true, terminal_reason: "blocking_limit" })
  assert.equal(await launch(["--resume", id]), first)
  await send({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } })
  await send({ type: "result", is_error: true, api_error_status: null, terminal_reason: "blocking_limit" })
  assert.deepEqual(await closed, [0, null])
  assert.notEqual(await launch(["--resume", id], { forwarded: ["--resume", file] }), first)
})

test("interactive continue skips later print sessions in the same project", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch, server, start } = await rotation(t)
  const sessionStart = (session_id: string) => ({ hook_event_name: "SessionStart", session_id, cwd: dir })
  const interactive = await launch([], { event: sessionStart(crypto.randomUUID()) })
  const headless = await launch(["-p"], { event: sessionStart(crypto.randomUUID()) })
  assert.notEqual(interactive, headless)
  await new Promise<void>(resolve => server.close(resolve))
  await start()
  assert.equal(await launch(["--continue"]), interactive)
  assert.equal(await launch(["-p", "--continue"]), headless)
})

test("the shared launcher adds tracking to existing profiles without replacing their settings or launcher", { skip: process.platform !== "linux" }, async t => {
  const originalSettings = { statusLine: { type: "command", command: "echo custom" },
    hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "cat >/dev/null" }] }] } }
  const oldLauncher = "#!/usr/bin/env node\nconsole.error('legacy launcher')\n"
  const { dir, launch } = await rotation(t, dir => {
    for (const name of ["one", "two"]) {
      const home = join(dir, "claude", name)
      writeFileSync(join(home, "launch.mjs"), oldLauncher)
      writeFileSync(join(home, "settings.json"), JSON.stringify(originalSettings))
    }
  })
  const session_id = crypto.randomUUID()
  const name = await launch([], { event: { hook_event_name: "SessionStart", session_id, cwd: dir } })
  const home = join(dir, "claude", name)
  assert.equal(await launch(["--resume", session_id]), name)
  const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
  assert.deepEqual(settings.statusLine, originalSettings.statusLine)
  assert.deepEqual(settings.hooks.SessionStart[0], originalSettings.hooks.SessionStart[0])
  assert.equal(settings.hooks.SessionStart.length, 2)
  assert.equal(readFileSync(join(home, "launch.mjs"), "utf8"), oldLauncher)
  await launch(["--resume", session_id], { event: { hook_event_name: "StopFailure", error: "rate_limit" } })
  await assert.rejects(launch(["--resume", session_id]), /no available quota/)
})

test("a reset-less hook report cannot replace a known active reset", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch } = await rotation(t)
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const outputText = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } })
  await launch(["-p", "--output-format", "stream-json"], { outputText })
  const db = new DatabaseSync(join(dir, "claude-rotation.db"), { readOnly: true })
  t.after(() => db.close())
  const registration = String(db.prepare("SELECT profile FROM selections").get()?.profile)
  const { selectClaude } = await import(new URL("../packages/teleproxy/src/claude-rotation.ts", import.meta.url).href)
  const { Router } = await import(new URL("../packages/teleproxy/src/routing.ts", import.meta.url).href)
  const readCooldown = () => db.prepare("SELECT cooldown FROM cooldowns WHERE profile = ?").get(registration)?.cooldown
  assert.equal(readCooldown(), resetsAt * 1000)
  await selectClaude(dir, new Router(), { event: "limited", registration })
  assert.equal(readCooldown(), resetsAt * 1000)
})

test("automatic Claude launches prefer the earliest reset and skip exhausted or rate-limited profiles", { skip: process.platform !== "linux" }, async t => {
  const { dir, launch } = await rotation(t)
  const now = Date.now()
  const record = (name: string, left: number, reset: number) =>
    writeFileSync(join(dir, "claude", name, "everyplace-quota.json"), JSON.stringify({ checked: now, week: { left, renews: now + reset } }))
  record("one", 90, 108_000_000)
  record("two", 10, 3600000)
  const session = crypto.randomUUID()
  assert.equal(await launch(["--session-id=" + session]), "two")
  record("two", 0, 3600000)
  await assert.rejects(launch(["--resume", session]), /no available quota/)
  assert.equal(await launch(["-p"]), "one")
  record("one", 0, 108_000_000)
  await assert.rejects(launch(["-p"]), /Claude accounts are out of quota or cooling down\. The first one is back in /)
  record("two", 0, -1000)
  assert.equal(await launch(["-p"], { event: { hook_event_name: "StopFailure", error: "rate_limit" } }), "two")
  await assert.rejects(launch(["-p"]), /Claude accounts are out of quota or cooling down\. The first one is back in /)
  record("one", 80, 108_000_000)
  assert.equal(await launch(["-p"]), "one")
})

test("plain JSON retains the rate-limit hook when the result exceeds the observation cap", { skip: process.platform !== "linux" }, async t => {
  const { launch } = await rotation(t)
  await launch(["-p", "--output-format", "json"], {
    event: { hook_event_name: "StopFailure", error: "rate_limit" },
    outputText: JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "x".repeat(70_000) }),
  })
  assert.equal(await launch(["-p"]), "two")
  assert.equal(await launch(["-p"]), "two")
})

test("Claude print mode passes through error results and only cools down on a real limit", { skip: process.platform !== "linux" }, async t => {
  const { launch } = await rotation(t)
  const session = crypto.randomUUID()
  const fail = (status: number) => launch(["-p", "--output-format", "stream-json"], {
    outputText: JSON.stringify({ type: "assistant", message: { content: "api_error_status 429" } }) + "\n"
      + JSON.stringify({ type: "result", session_id: status === 429 ? session : crypto.randomUUID(), is_error: true, api_error_status: status }) + "\n",
  })
  await fail(403)
  assert.equal(await launch(["-p"]), "two")
  assert.equal(await launch(["-p"]), "one")
  await fail(429)
  await assert.rejects(launch(["--resume", session]), /no available quota/)
  assert.equal(await launch(["-p"]), "one")
  assert.equal(await launch(["-p"]), "one")
  await launch(["-p", "--output-format=text"], { outputText: "API Error: Request rejected (429)\n" })
  await assert.rejects(launch(["-p"]), /Claude accounts are out of quota or cooling down\. The first one is back in /)
})

test("Claude accounts keep separate homes and forward SDK arguments, input and exit status", { skip: process.platform !== "linux" }, async t => {
  const { dir, env, run, auth } = fixture(t)
  const first = await auth("login", "one")
  assert.equal(first.status, 0, first.stderr + first.stdout)
  assert.equal((await auth("login", "two")).status, 0)
  const profiles = JSON.parse((await run("status", "claude")).stdout)
  assert.equal(profiles.length, 2)
  for (const { name, home, executable } of profiles) {
    assert.equal(home, join(dir, "claude", name))
    assert.equal(statSync(home).mode & 0o777, 0o700)
    assert.equal(statSync(executable).mode & 0o777, 0o700)
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
    assert.equal(settings.forceLoginMethod, "claudeai")
    assert.equal(settings.autoContinueAtUsageLimit, true)
    const args = ["-p", "--resume", "a b", "--output-format", "stream-json", "$(ignored)"]
    const child = await spawnAsync(executable, args, { env, input: "hello" })
    assert.equal(child.status, 3, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), { args, home, stdin: "hello" })
  }
  assert.equal((await auth("logout", "one", true)).status, 7)
  assert.equal(JSON.parse((await run("status", "claude")).stdout).length, 2)
  assert.equal((await auth("logout", "one")).status, 0)
  assert.equal((await run("claude", "one", "-p")).status, 1)
  assert.equal((await run("claude", "two", "-p")).status, 3)
})

test("Claude account operations reject traversal, symlinks, failed sign-in and read-only writes", { skip: process.platform !== "linux" }, async t => {
  const { dir, env, run, auth } = fixture(t)
  assert.equal((await auth("login", "test", true)).status, 7)
  assert.equal(existsSync(join(dir, "claude", "test", "launch.mjs")), false)
  assert.equal((await auth("login", "../outside")).status, 1)
  const target = join(dir, "untouched")
  writeFileSync(target, "safe")
  symlinkSync(target, join(dir, "claude", "test", "launch.mjs"))
  assert.equal((await auth("login", "test")).status, 1)
  assert.equal(readFileSync(target, "utf8"), "safe")
  assert.equal((await run("login", "claude", "other")).status, 1)
  Object.assign(env, { TELEPROXY_POOL_READ_ONLY: "1" })
  assert.equal((await auth("login", "other")).status, 1)
  assert.equal(existsSync(join(dir, "claude", "other")), false)
})

test("partial Claude status-line updates retain active polled quota without refreshing model readings", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-quota-"))
  const home = join(dir, "claude", "studio")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const launcher = join(home, "launch.mjs")
  copyFileSync(new URL("../packages/teleproxy/src/claude-launch.mjs", import.meta.url), launcher)
  const file = join(home, "everyplace-quota.json")
  const input = join(home, "input.json")
  const now = Math.floor(Date.now() / 1000)
  const week = { left: 0, renews: (now + 86400) * 1000 }
  const models = { opus: week }
  writeFileSync(file, JSON.stringify({ checked: now * 1000 - 21 * 60_000, week, models }))

  const record = async (rate_limits: object) => {
    writeFileSync(input, JSON.stringify({ rate_limits }))
    const fd = openSync(input, "r")
    try {
      const line = await spawnAsync(process.execPath, [launcher, "--teleproxy-status-line"], { stdio: [fd, "ignore", "inherit"] })
      assert.equal(line.status, 0)
    } finally {
      closeSync(fd)
    }
    const { session, week, models } = JSON.parse(readFileSync(file, "utf8"))
    return { session, week, models }
  }
  const session = { left: 90, renews: (now + 3600) * 1000 }
  const { manage } = await import(new URL("../packages/teleproxy/src/control.ts", import.meta.url).href)
  const proxy = (action: string) => manage({ accounts: [], dir }, "/" + action, {})
  assert.deepEqual(await record({ five_hour: { used_percentage: 10, resets_at: now + 3600 } }), { session, week, models })
  const partial = await quotaReport(proxy, "device", false)
  assert.equal(partial.report.accounts[0].week, null)
  assert.deepEqual(partial.report.accounts[0].session, session)
  assert.deepEqual(await record({ seven_day: { used_percentage: 20, resets_at: now + 86400 } }), {
    session, week: { ...week, left: 80 }, models,
  })
  const { report } = await quotaReport(proxy, "device", false)
  assert.equal(report.accounts[0].week.left, 80)
  assert.deepEqual(report.accounts[0].session, session)
  assert.deepEqual(report.accounts[0].models, [])
})

test("an idle session's older status line does not replace a newer quota reading", async t => {
  const home = mkdtempSync(join(tmpdir(), "claude-idle-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const launcher = join(home, "launch.mjs")
  copyFileSync(new URL("../packages/teleproxy/src/claude-launch.mjs", import.meta.url), launcher)
  const file = join(home, "everyplace-quota.json")
  const now = Math.floor(Date.now() / 1000)
  const record = async (used_percentage: number, resets_at: number) => {
    const line = await spawnAsync(process.execPath, [launcher, "--teleproxy-status-line"], { input: JSON.stringify({ rate_limits: { seven_day: { used_percentage, resets_at } } }) })
    assert.equal(line.status, 0, line.stderr)
    return { shown: line.stdout.trim().split(" · ").at(-1), week: JSON.parse(readFileSync(file, "utf8")).week }
  }
  const soon = now + 86400
  // The usage poll records the same reset with milliseconds.
  const spent = { left: 0, renews: soon * 1000 + 400 }
  writeFileSync(file, JSON.stringify({ checked: Date.now(), week: spent }))
  assert.deepEqual(await record(40, soon), { shown: "7d 0% left", week: spent })

  writeFileSync(file, JSON.stringify({ checked: Date.now(), clearedWeek: spent.renews }))
  assert.equal((await record(100, soon)).week, undefined)

  // The week started over early. A session that has not replied since still has the old one.
  const later = now + 7 * 86400
  const fresh = { left: 99, renews: later * 1000 }
  assert.deepEqual(await record(1, later), { shown: "7d 99% left", week: fresh })
  assert.deepEqual(await record(100, soon), { shown: "7d 99% left", week: fresh })
  assert.deepEqual(await record(3, later), { shown: "7d 97% left", week: { ...fresh, left: 97 } })
})

test("the installed status line shares only current Claude limits and never calls provider management", { skip: process.platform !== "linux" }, async t => {
  const { dir, env, run, auth } = fixture(t)
  for (const name of ["first", "next", "full"]) assert.equal((await auth("login", name)).status, 0)
  const now = Math.floor(Date.now() / 1000)
  const record = async (name: string, used: number, reset: number) => {
    const home = join(dir, "claude", name)
    const { statusLine } = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
    const input = JSON.stringify({ transcript_path: "/private/path", rate_limits: {
      five_hour: { used_percentage: used, resets_at: now + reset, extra: "private" },
      seven_day: { used_percentage: 50, resets_at: now - 1 },
    } })
    const line = await spawnAsync("sh", ["-c", statusLine.command], { input, env })
    assert.equal(line.status, 0, line.stderr)
    assert.match(line.stdout, new RegExp(`${100 - used}% left`))
    const file = join(home, "everyplace-quota.json")
    assert.doesNotMatch(readFileSync(file, "utf8"), /private|transcript/)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  await record("first", 40, 3600)
  await record("next", 90, 1800)
  await record("full", 100, 1200)
  const file = join(dir, "claude", "next", "everyplace-quota.json")
  const opus = { left: 3, renews: (now + 7200) * 1000 }
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), plan: "max5",
    models: { opus, "private@example.test": opus, expired: { left: 40, renews: 1 } } }))
  const profiles = JSON.parse((await run("status", "claude")).stdout)
  assert.deepEqual(profiles.map((p: { name: string }) => p.name), ["first", "next", "full"])
  const { manage } = await import(new URL("../packages/teleproxy/src/control.ts", import.meta.url).href)
  const proxy = async (action: string) => {
    assert.equal(action, "auth-files")
    return manage({ accounts: [], dir }, "/" + action, {})
  }
  const { report, resets } = await quotaReport(proxy, "device", true)
  const { accounts } = v.parse(TeleproxyReport, report)
  const next = accounts.find((a: { name: string }) => a.name === "next")!
  assert.equal(next.provider, "claude")
  assert.deepEqual(next.session, { left: 10, renews: (now + 1800) * 1000 })
  assert.equal(next.week, null)
  assert.equal(next.plan, "max5")
  assert.deepEqual(next.models, [{ name: "opus", ...opus }])
  assert.equal(accounts.find((a: { name: string }) => a.name === "first")!.plan, null)
  assert.equal(resets.size, 0)
  assert.doesNotMatch(JSON.stringify(report), /private|launch|claude-next|transcript|pool-/)
  assert.equal((await auth("logout", "next")).status, 0)
  assert.equal(existsSync(join(dir, "claude", "next", "everyplace-quota.json")), false)
  assert.equal((await quotaReport(proxy, "device", true)).report.accounts.length, 2)
})

test("upgrading the shared launcher refreshes the managed status line without changing registration", { skip: process.platform !== "linux" }, async t => {
  const { dir, run, auth, env } = fixture(t)
  assert.equal((await auth("login", "studio")).status, 0)
  const home = join(dir, "claude", "studio")
  const launch = join(home, "launch.mjs")
  const settings = () => JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
  writeFileSync(launch, "#!/usr/bin/env node\nprocess.exit(1)\n")
  const inode = statSync(launch).ino
  const before = settings()
  assert.equal((await auth("login", "custom")).status, 0)
  const custom = join(dir, "claude", "custom", "settings.json")
  writeFileSync(custom, "malformed")
  const path = join(home, "everyplace-quota.json")
  const checked = Date.now() - 1800_000
  const reset = Math.floor(Date.now() / 1000) + 3600
  writeFileSync(path, JSON.stringify({ checked, plan: "max20", models: { opus: { left: 10, renews: reset * 1000 } } }))
  assert.equal((await run("claude", "--launcher")).status, 0)
  const after = settings()
  assert.equal(readFileSync(custom, "utf8"), "malformed")
  assert.notEqual(after.statusLine.command, before.statusLine.command)
  assert.deepEqual({ ...after, statusLine: before.statusLine }, before)
  assert.equal(statSync(launch).ino, inode)
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 50, resets_at: reset } } })
  const line = await spawnAsync("sh", ["-c", after.statusLine.command], { input, env })
  assert.equal(line.status, 0)
  const result = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(result.plan, "max20")
  assert.equal(result.modelChecked.opus, checked)
  assert.equal(result.session.left, 50)
})
})
