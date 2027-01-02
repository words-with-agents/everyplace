import assert from "node:assert/strict"
import { execFile, spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { fastAssistantModel, fastStdinUser, hash, indexOfInRange, rateLimitScope, route, runPoolClaude, supportsHandoff } from "../src/claude-launch.mjs"

function fixture(t: TestContext, prefix = "claude-launch-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const socket = join(dir, "control.sock")
  const requests: string[] = []
  const bodies: string[] = []
  const server = createServer()
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function listen(reply: (res: ServerResponse) => void) {
    server.on("request", (req, res) => {
      requests.push(`${req.method} ${req.url}`)
      let body = ""
      req.on("data", chunk => { body += chunk }).on("end", () => bodies.push(body))
      reply(res)
    })
    server.listen(socket)
    await once(server, "listening")
  }
  const env = { HOME: dir, PATH: join(dir, "bin") }
  const args = ["-p", "private prompt"]
  const launcher = join(dir, "claude", "auto.mjs")
  const home = join(dir, "claude", "studio")
  mkdirSync(home, { recursive: true })
  copyFileSync(new URL("../src/claude-launch.mjs", import.meta.url), launcher)
  mkdirSync(env.PATH)
  writeFileSync(join(env.PATH, "claude"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CLAUDE_CONFIG_DIR/launches"\n', { mode: 0o700 })
  const launch = (extraArgs = args) => promisify(execFile)(process.execPath, [launcher, ...extraArgs], { env, timeout: 30_000 })
  return { dir, home, launcher, socket, requests, bodies, listen, env, args, launch }
}

function terminalLaunch(dir: string, env: NodeJS.ProcessEnv) {
  const script = `
    process.stdin.isTTY = process.stdout.isTTY = true
    const { runPoolClaude } = await import(process.argv[1])
    process.exitCode = await runPoolClaude(process.env.HOME, [], process.env)
  `
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, join(dir, "claude", "auto.mjs")], { env })
}

test("the automatic launcher waits past five seconds and sends the prompt once", async t => {
  const { home, requests, listen, launch } = fixture(t)
  await listen(res => {
    setTimeout(() => res.end(JSON.stringify({ name: "studio", registration: "test" })), 5500)
  })
  await launch()
  assert.deepEqual(requests, ["POST /claude"])
  assert.equal(readFileSync(join(home, "launches"), "utf8"), "-p private prompt\n")
})

test("interactive fallback keeps both handoff hooks in the same settings", async t => {
  const { dir, home, listen, env } = fixture(t)
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test", subagentModel: "opus" })))
  await terminalLaunch(dir, env)
  const args = readFileSync(join(home, "launches"), "utf8").trim()
  assert.equal(args.split("--settings ").length, 2)
  const settings = JSON.parse(args.slice("--settings ".length))
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, "opus")
  for (const event of ["UserPromptSubmit", "PreToolUse"])
    assert.match(settings.hooks[event][0].hooks[0].command, /--teleproxy-hook$/)
})

test("a tool call starts the hook only when the terminal marker has something to clear", async t => {
  const { dir, home, listen, env } = fixture(t, "claude it's \"$HOME\" `x` ")
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test" })))
  await terminalLaunch(dir, env)
  const settings = JSON.parse(readFileSync(join(home, "launches"), "utf8").trim().slice("--settings ".length))
  const command: string = settings.hooks.PreToolUse[0].hooks[0].command
  const id = /\.rotation-([a-f0-9-]{36})/.exec(command)![1]!
  const marker = join(home, ".rotation-" + id)
  const hook = join(home, "rotation-hook.mjs")
  const source = readFileSync(hook)
  const starts = hook + ".starts"
  const run = (input: string) => spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, EVERYPLACE_CLAUDE_REGISTRATION: "test", EVERYPLACE_CLAUDE_TERMINAL: id } })
  const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { content: "x".repeat(5_000_000) } })

  writeFileSync(hook, '#!/bin/sh\necho "$@" >> "$0.starts"\ncat\necho failed >&2\nexit 7\n', { mode: 0o700 })
  const idle = () => {
    const result = run(event)
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""])
  }
  idle()
  writeFileSync(marker, "", { mode: 0o600 })
  idle()
  chmodSync(marker, 0)
  idle()
  assert.equal(existsSync(starts), false)

  const other = join(home, "other")
  writeFileSync(other, "")
  const pending = [
    () => writeFileSync(marker, "limited:key"),
    () => writeFileSync(marker, "prompt", { mode: 0 }),
    () => symlinkSync(other, marker),
    () => symlinkSync(join(home, "missing"), marker),
    () => mkdirSync(marker),
  ]
  for (const prepare of pending) {
    rmSync(marker, { recursive: true, force: true })
    prepare()
    const result = run(event)
    assert.deepEqual([result.status, result.stdout === event, result.stderr], [7, true, "failed\n"])
  }
  assert.equal(readFileSync(starts, "utf8"), "--teleproxy-hook\n".repeat(pending.length))

  writeFileSync(hook, source, { mode: 0o700 })
  rmSync(marker, { recursive: true, force: true })
  writeFileSync(marker, "limited:key")
  assert.deepEqual([run(event).status, readFileSync(marker, "utf8")], [0, ""])
})

test("file settings stay private during fallback and are removed after exit", async t => {
  const { dir, listen, args, launch, env } = fixture(t)
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test", subagentModel: "opus" })))
  const original = join(dir, "client.json")
  writeFileSync(original, JSON.stringify({ env: { TOKEN: "secret" } }))
  args.push("--settings", original)
  writeFileSync(join(env.PATH, "claude"), `#!${process.execPath}
    const fs = require("node:fs")
    const file = process.argv.at(-1)
    fs.writeFileSync(process.env.HOME + "/record", JSON.stringify({
      args: process.argv, file, mode: fs.statSync(file).mode & 0o777, settings: JSON.parse(fs.readFileSync(file))
    }))
  `)
  await launch()
  const record = JSON.parse(readFileSync(join(dir, "record"), "utf8"))
  assert.ok(!record.args.join(" ").includes("secret"))
  assert.equal(record.mode, 0o600)
  assert.deepEqual(record.settings.env, { TOKEN: "secret", CLAUDE_CODE_SUBAGENT_MODEL: "opus" })
  assert.equal(existsSync(record.file), false)
  assert.deepEqual(JSON.parse(readFileSync(original, "utf8")), { env: { TOKEN: "secret" } })
})

test("a subagent fallback goes into the launch settings", async t => {
  const { home, listen, launch, args } = fixture(t)
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test", subagentModel: "claude-opus-5-5" })))
  await launch()
  args.push("--settings", JSON.stringify({ fastMode: false, env: { KEEP: "1" } }), "--", "--settings")
  await launch()
  assert.deepEqual(readFileSync(join(home, "launches"), "utf8").trim().split("\n"), [
    '--settings {"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"claude-opus-5-5"}} -p private prompt',
    '-p private prompt --settings {"fastMode":false,"env":{"KEEP":"1","CLAUDE_CODE_SUBAGENT_MODEL":"claude-opus-5-5"}} -- --settings',
  ])
})

test("older Claude resumes on the owner when only the reserve prompted a handoff", async t => {
  const { home, args, env, listen, launch, bodies } = fixture(t)
  args.splice(0, args.length, "--resume", "original")
  writeFileSync(join(env.PATH, "claude"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.301; else echo "$@" >> "$CLAUDE_CONFIG_DIR/launches"; fi\n')
  const limited = { error: "session_limited" }
  const probe = { name: "other", transcript: "/other/session.jsonl" }
  const replies = [limited, probe, { name: "studio" }, limited, probe, limited]
  await listen(res => res.end(JSON.stringify(replies.shift())))
  await launch()
  assert.equal(JSON.parse(bodies[2]).canHandoff, false)
  assert.equal(JSON.parse(bodies[2]).handoff, undefined)
  await assert.rejects(launch(), { stderr: /requires Claude Code 2\.1\.302 or newer/ })
  assert.equal(readFileSync(join(home, "launches"), "utf8"), "--resume original\n")
})

test("a stalled selection times out without selecting again", async t => {
  const { dir, args, env, listen, requests } = fixture(t)
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  await listen(() => deadline.abort())
  await assert.rejects(runPoolClaude(dir, args, env), { message: "Timed out after 20s waiting for Teleproxy to select a Claude account" })
  assert.deepEqual(timeout.mock.calls[0].arguments, [20_000])
  assert.deepEqual(requests, ["POST /claude"])
})

test("a stalled handoff selection gets the same 20 s as the first one", async t => {
  const { dir, args, env, listen, requests } = fixture(t)
  args.splice(0, args.length, "--resume", "original")
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  await listen(res => requests.length === 1 ? res.end(JSON.stringify({ error: "session_limited" })) : deadline.abort())
  await assert.rejects(runPoolClaude(dir, args, env), { message: "Timed out after 20s waiting for Teleproxy to select a Claude account" })
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [20_000, 20_000])
  assert.deepEqual(requests, ["POST /claude", "POST /claude"])
})

test("only a missing or refused control socket suggests starting Teleproxy", async t => {
  const { socket, launch } = fixture(t)
  await assert.rejects(launch(), { code: 1, stderr: /^Teleproxy control socket unavailable \(ENOENT\).+Start the native Teleproxy service/ })
  writeFileSync(socket, "")
  await assert.rejects(launch(), { code: 1, stderr: /^Teleproxy control socket unavailable \(ECONNREFUSED\).+Start the native Teleproxy service/ })
})

test("a refusal from the service names the status and what to check", async t => {
  const { listen, launch } = fixture(t)
  await listen(res => res.writeHead(400).end("{}"))
  await assert.rejects(launch(), { code: 1, stderr: /^Teleproxy refused Claude rotation \(HTTP 400\)\. Check that the launcher and the native Teleproxy service run the same version/ })
})

test("the launcher prints why no profile is available, and keeps the old text for a service that sends none", async t => {
  const { listen, launch } = fixture(t)
  let reply: Record<string, unknown> = {
    error: "no_capacity",
    message: "All 2 Claude accounts are out of quota or cooling down. The first one is back in 5 min (Mon 22:17).",
  }
  await listen(res => res.end(JSON.stringify(reply)))
  await assert.rejects(launch(), { code: 1, stderr: String(reply.message) + "\n" })
  reply = { error: "no_capacity" }
  await assert.rejects(launch(), { code: 1, stderr: "No available Claude account\n" })
  reply = {
    error: "session_limited",
    message: "All 3 Claude accounts are out of quota for claude-fable-5-2 or cooling down. The first one is back in 1 d 20 h (Mon 06:00). Opus, Sonnet, and Haiku still have quota — switch models to continue.",
  }
  await assert.rejects(launch(), { code: 1, stderr: String(reply.message) + "\n" })
  reply = { error: "session_limited" }
  await assert.rejects(launch(), { code: 1, stderr: "This session's Claude account has no available quota. Resume after the reset.\n" })
})

test("a dropped connection reports the socket code without retrying", async t => {
  const { listen, launch, requests } = fixture(t)
  await listen(res => res.destroy())
  await assert.rejects(launch(), { code: 1, stderr: "Teleproxy control socket failed (ECONNRESET)\n" })
  assert.deepEqual(requests, ["POST /claude"])
})

test("the launcher keeps malformed control replies out of stderr", async t => {
  const { listen, launch } = fixture(t)
  await listen(res => res.end("private response"))
  await assert.rejects(launch(), { code: 1, stderr: "Invalid Teleproxy response for Claude rotation\n" })
})

test("rateLimitScope names the model family, an account-wide limit, or neither", () => {
  assert.equal(rateLimitScope({ rateLimitType: "five_hour" }), "")
  assert.equal(rateLimitScope({ rateLimitType: "seven_day" }), "")
  assert.equal(rateLimitScope({}), "")
  assert.equal(rateLimitScope({ rateLimitType: "seven_day_opus" }), "opus")
  const overage = (sevenDay: string) => ({
    rateLimitType: "seven_day_overage_included",
    unifiedWindows: { seven_day: { status: sevenDay }, seven_day_overage_included: { status: "rejected" } },
  })
  assert.equal(rateLimitScope(overage("allowed")), "fable")
  assert.equal(rateLimitScope(overage("rejected")), "")
  assert.equal(rateLimitScope({ rateLimitType: "seven_day_new_model" }), undefined)
})

const reset = Math.floor(Date.now() / 1000) + 3600
const registration = "a".repeat(64)

// Runs a fake stream-json Claude that prints these events and returns the cooldowns the launcher reported.
async function reportedLimits(t: TestContext, model: string, lines: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "claude-limit-scope-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })
  const init = { type: "system", subtype: "init", session_id: "s1", model }
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
for (const line of ${JSON.stringify([init, ...lines])}) console.log(JSON.stringify(line))
`, { mode: 0o700 })

  const events: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      events.push(payload)
      if (payload.event) res.end("{}")
      else res.end(JSON.stringify({ name: "studio", registration }))
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH ?? ""}` }
  const code = await runPoolClaude(dir, ["-p", "--output-format", "stream-json", "--model", model, "hi"], env)
  assert.equal(code, 0)
  return events.filter(e => e.event === "limited")
}

const rejected = (rateLimitType: string, unifiedWindows?: object) =>
  ({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: reset, rateLimitType, unifiedWindows } })
const fableOverage = rejected("seven_day_overage_included", { seven_day: { status: "allowed" }, seven_day_overage_included: { status: "rejected" } })
const limitedResult = { type: "result", is_error: true, api_error_status: 429, session_id: "s1" }
const okResult = { type: "result", is_error: false, session_id: "s1" }
const opusReply = { type: "assistant", message: { model: "claude-opus-5-5", content: [] } }
const subagentFailed = (model: string) => ({
  type: "system", subtype: "task_updated", patch: {
    status: "failed",
    error: `Agent terminated early due to an API error: You've hit your limit (error type rate_limit, HTTP 429, model sent to the API: ${model})`,
  },
})

const subscriptionMessage = "Claude Code can't use your Claude subscription, usually because a payment is past due"
const subscriptionResult = { type: "result", is_error: true, result: subscriptionMessage, session_id: "s-h", num_turns: 1 }

test("only a failed subscription result cools the whole Claude account", async t => {
  const limits = await reportedLimits(t, "claude-opus-5-6", [
    { ...subscriptionResult, is_error: false },
    { ...subscriptionResult, result: "Permission denied", api_error_status: 403 },
    { ...subscriptionResult, parent_tool_use_id: "child" },
    subscriptionResult,
  ])
  assert.deepEqual(limits, [{ event: "limited", registration }])
})

test("a terminal subscription failure marks the unanswered prompt for handoff", async t => {
  const { home, launcher, listen, bodies } = fixture(t)
  await listen(res => res.end("{}"))
  const hook = join(home, "rotation-hook.mjs")
  copyFileSync(launcher, hook)
  const id = randomUUID()
  const env = { EVERYPLACE_CLAUDE_REGISTRATION: registration, EVERYPLACE_CLAUDE_TERMINAL: id }
  for (const hook_event_name of ["UserPromptSubmit", "StopFailure"]) {
    const child = spawn(process.execPath, [hook, "--teleproxy-hook"], { env })
    child.stdin.end(JSON.stringify({ hook_event_name, prompt_id: "p", session_id: id, error: "billing_error", last_assistant_message: subscriptionMessage }))
    assert.equal((await once(child, "close"))[0], 0)
  }
  assert.deepEqual(bodies.map(body => JSON.parse(body)), [{ event: "limited", registration }])
  assert.equal(readFileSync(join(home, ".rotation-" + id), "utf8"), "limited:" + hash("session", id))
})

test("text output quoting a subscription failure cools the account only on error", async t => {
  const { env, launch, listen, bodies } = fixture(t)
  await listen(res => res.end(JSON.stringify({ name: "studio", registration })))
  writeFileSync(join(env.PATH, "claude"), `#!/bin/sh
echo "${subscriptionMessage}"
exit "$2"
`)
  await launch(["-p", "0"])
  await assert.rejects(launch(["-p", "1"]), { code: 1 })
  assert.deepEqual(bodies.map(body => JSON.parse(body)).filter(e => e.event === "limited"), [{ event: "limited", registration }])
})

test("printClaude suppresses the bare 429 fallback only for the turn with a rejection event", async t => {
  const limited = await reportedLimits(t, "claude-fable-5-2", [fableOverage, limitedResult, limitedResult, rejected("seven_day"), limitedResult])
  assert.deepEqual(limited, [
    { event: "limited", registration, reset, model: "fable" },
    { event: "limited", registration },
    { event: "limited", registration, reset, rateLimitType: "seven_day" },
  ])
})

test("the launcher forwards the actor and hints raw and keeps the actor in Claude's environment", async t => {
  const { home, bodies, launcher, env, listen } = fixture(t)
  writeFileSync(join(env.PATH, "claude"), '#!/bin/sh\necho "$WHOACTED_ACTOR" >> "$CLAUDE_CONFIG_DIR/actors"\n', { mode: 0o700 })
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test" })))
  const run = (extra: Record<string, string>) => promisify(execFile)(process.execPath, [launcher, "-p", "hi"], { env: { ...env, ...extra }, timeout: 30_000 })
  await run({ WHOACTED_ACTOR: "kind=service; origin=babysitter", CI: "1" })
  await run({})
  await run({ WHOACTED_ACTOR: "x".repeat(257) })
  const sent = bodies.map(body => JSON.parse(body))
  assert.deepEqual([sent[0].actor, sent[0].hints], ["kind=service; origin=babysitter", { ci: true, terminal: false, stream: false }])
  assert.deepEqual([sent[1].actor, sent[1].hints.ci], [undefined, false])
  assert.equal(sent[2].actor, undefined)
  assert.equal(readFileSync(join(home, "actors"), "utf8").split("\n")[0], "kind=service; origin=babysitter")
})

test("a Fable subagent's overage limit cools Fable without rejecting the Opus parent turn", async t => {
  const limited = await reportedLimits(t, "claude-opus-5-5", [
    opusReply, fableOverage, subagentFailed("claude-fable-5-2"), opusReply, okResult, limitedResult,
  ])
  assert.deepEqual(limited, [
    { event: "limited", registration, reset, model: "fable" },
    { event: "limited", registration },
  ])
})

test("an unnamed model limit goes to the subagent model its task error names", async t => {
  const limited = await reportedLimits(t, "claude-opus-5-5", [
    opusReply, rejected("seven_day_new_model"), subagentFailed("claude-sonnet-5-5"), opusReply, okResult,
  ])
  assert.deepEqual(limited, [{ event: "limited", registration, reset, model: "claude-sonnet-5-5" }])
})

test("an unnamed model limit goes to the parent model when the parent turn fails", async t => {
  const rateLimited = { type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [] } }
  for (const failure of [[rateLimited, limitedResult], [limitedResult]]) {
    const limited = await reportedLimits(t, "claude-opus-5-5", [opusReply, rejected("seven_day_new_model"), ...failure])
    assert.deepEqual(limited, [{ event: "limited", registration, reset, model: "claude-opus-5-5" }])
  }
})

test("an unnamed model limit is dropped when the parent keeps going", async t => {
  for (const next of [opusReply, okResult]) {
    const limited = await reportedLimits(t, "claude-opus-5-5", [opusReply, rejected("seven_day_new_model"), next, okResult])
    assert.deepEqual(limited, [])
  }
})

test("stream-json SDK refusal completes control handshake and emits an error result frame", async t => {
  const { launcher, listen, env } = fixture(t)
  const message = "All 3 Claude accounts are out of quota for claude-fable-5-2 or cooling down. The first one is back in 1 d 21 h (Mon 06:00)."
  await listen(res => res.end(JSON.stringify({ error: "no_capacity", message })))
  const child = spawn(process.execPath, [
    launcher, "--output-format", "stream-json", "--input-format", "stream-json", "--session-id", "sess-123",
  ], { env, stdio: ["pipe", "pipe", "pipe"] })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const nextFrame = async () => JSON.parse((await lines.next()).value ?? "")
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })

  child.stdin.write(JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "initialize" } }) + "\n")
  const init = await nextFrame()
  assert.equal(init.type, "control_response")
  assert.equal(init.response.request_id, "r1")
  assert.equal(init.response.subtype, "success")
  assert.deepEqual(init.response.response, {
    commands: [],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [],
    account: {},
    hook_on_failure_supported: true,
  })

  child.stdin.write(JSON.stringify({ type: "control_request", request_id: "r2", request: { subtype: "mcp_set_servers", servers: {} } }) + "\n")
  const mcp = await nextFrame()
  assert.equal(mcp.type, "control_response")
  assert.equal(mcp.response.request_id, "r2")
  assert.deepEqual(mcp.response.response.errors, {})

  child.stdin.write(JSON.stringify({ type: "control_request", request_id: "r3", request: { subtype: "set_model", model: "opus" } }) + "\n")
  const unsupported = await nextFrame()
  assert.equal(unsupported.type, "control_response")
  assert.equal(unsupported.response.request_id, "r3")
  assert.equal(unsupported.response.subtype, "error")
  assert.equal(unsupported.response.error, "Unsupported control request: set_model")

  const promptUuid = "11111111-1111-4111-8111-111111111111"
  child.stdin.write(JSON.stringify({ type: "user", uuid: promptUuid, message: { role: "user", content: "hi" } }) + "\n")
  const result = await nextFrame()
  assert.equal(result.type, "result")
  assert.equal(result.subtype, "error_during_execution")
  assert.equal(result.is_error, true)
  assert.equal(result.num_turns, 0)
  assert.deepEqual(result.usage, {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    server_tool_use: {
      web_search_requests: 0,
      web_fetch_requests: 0,
    },
    service_tier: "standard",
  })
  assert.deepEqual(result.errors, [message])
  assert.equal(result.user_message_uuid, promptUuid)
  assert.equal(result.session_id, "sess-123")

  const [code] = await once(child, "close")
  assert.equal(code, 1)
  assert.equal(stderr, message + "\n")
})

test("stream-json SDK refusal reads each prompt as one line and keeps its message ID", async t => {
  const { launcher, listen, env } = fixture(t)
  await listen(res => res.end(JSON.stringify({ error: "no_capacity", message: "Out of quota." })))
  const uuid = "11111111-1111-4111-8111-111111111111"
  const prompt = (content: string) => Buffer.from(JSON.stringify({ type: "user", message: { role: "user", content }, uuid }))
  const init = Buffer.from(JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "initialize" } }))
  const split = (line: Buffer, character: string) => {
    const at = line.indexOf(character) + 1
    return [line.subarray(0, at), line.subarray(at)]
  }
  const cases: Record<string, { chunks: Array<Buffer | string>, end?: boolean, replies?: number }> = {
    "U+2028": { chunks: [prompt("a\u2028b"), "\n"] },
    "U+2029": { chunks: [prompt("a\u2029b"), "\n"] },
    "CRLF": { chunks: [Buffer.concat([init, Buffer.from("\r\n"), prompt("a\u2028b"), Buffer.from("\r\n")])], replies: 1 },
    "a character split between chunks": { chunks: [...split(prompt("a\u2028😀b"), "😀"), "\n"] },
    "a separator split between chunks": { chunks: [...split(prompt("a\u2029b"), "\u2029"), "\n"] },
    "no final newline": { chunks: [prompt("a\u2028b")], end: true },
  }
  await Promise.all(Object.entries(cases).map(async ([name, { chunks, end, replies = 0 }]) => {
    const child = spawn(process.execPath, [
      launcher, "--output-format", "stream-json", "--input-format", "stream-json",
    ], { env, stdio: ["pipe", "pipe", "ignore"] })
    t.after(() => child.kill())
    let stdout = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    const closed = once(child, "close")
    for (const chunk of chunks) {
      child.stdin.write(chunk)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    // Except for the last case, stdin stays open: a missed prompt would wait for the 5 s timeout and lose the ID.
    if (end) child.stdin.end()
    const [code] = await closed
    const frames = stdout.trimEnd().split("\n").map(line => JSON.parse(line))
    assert.equal(code, 1, name)
    assert.equal(frames.length, replies + 1, name)
    assert.equal(frames.at(-1).user_message_uuid, uuid, name)
  }))
})

test("stream-json keeps unexpected launcher exceptions out of the result frame", async t => {
  const { home, listen, launch } = fixture(t)
  writeFileSync(join(home, "settings.json"), '{"env":{"API_KEY":PRIVATE_DEMO}}')
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test" })))
  let failure: { code?: number, stdout?: string, stderr?: string } | undefined
  try {
    await launch(["-p", "--output-format=stream-json", "hello"])
  } catch (error) {
    failure = error as typeof failure
  }
  assert.equal(failure?.code, 1)
  assert.match(failure?.stderr ?? "", /PRIVATE_DE/)
  const frame = JSON.parse(failure?.stdout?.trim() ?? "")
  assert.deepEqual(frame.errors, ["Claude launcher failed before starting. Check the server logs."])
  assert.doesNotMatch(failure?.stdout ?? "", /PRIVATE_DE|API_KEY/)
})

test("one-shot stream-json refusal emits an error result immediately without waiting on stdin", async t => {
  const { listen, launch } = fixture(t)
  const message = "This session's Claude account is out of quota for fable or cooling down."
  await listen(res => res.end(JSON.stringify({ error: "session_limited", message })))
  let failure: { code?: number, stdout?: string, stderr?: string } | undefined
  try {
    await launch(["-p", "--output-format=stream-json", "--resume", "sess-456", "hello"])
  } catch (error) {
    failure = error as typeof failure
  }
  assert.equal(failure?.code, 1)
  assert.equal(failure?.stderr, message + "\n")
  const frame = JSON.parse(failure?.stdout?.trim() ?? "")
  assert.equal(frame.type, "result")
  assert.equal(frame.subtype, "error_during_execution")
  assert.equal(frame.is_error, true)
  assert.equal(frame.num_turns, 0)
  assert.deepEqual(frame.errors, [message])
  assert.equal(frame.session_id, "sess-456")
})

test("a fixed account launches without the service", async t => {
  const { dir, home, launch } = fixture(t)
  writeFileSync(join(home, "launch.mjs"), "")
  writeFileSync(join(dir, "selection.json"), JSON.stringify({ claude: "studio" }))
  await launch()
  assert.equal(readFileSync(join(home, "launches"), "utf8"), "-p private prompt\n")
})

test("a fixed account that is not signed in says how to go back to Auto", async t => {
  const { dir, launch } = fixture(t)
  writeFileSync(join(dir, "selection.json"), JSON.stringify({ claude: "studio" }))
  await assert.rejects(launch(), ({ stderr }: { stderr: string }) => /studio.*everyplace accounts use claude auto/.test(stderr))
})

test("Auto keeps routing through the service", async t => {
  const { dir, launch } = fixture(t)
  writeFileSync(join(dir, "selection.json"), "{}")
  await assert.rejects(launch(), ({ stderr }: { stderr: string }) => stderr.includes("Teleproxy control socket unavailable"))
})

test("sdkSession skips JSON.parse for stream_event, tool_progress, and post-answer user stdout frames while preserving handoff and restore checks", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-sdk-fast-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })

  const reg1 = "a".repeat(64)
  const reg2 = "b".repeat(64)
  let handoffs = 0
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      if (payload.event) res.end("{}")
      else if (payload.handoff && payload.probe) {
        res.end(JSON.stringify({ registration: reg2, transcript: join(dir, "session.jsonl") }))
      } else if (payload.handoff) {
        handoffs++
        res.end(JSON.stringify({ name: "studio", registration: reg2, transcript: join(dir, "session.jsonl") }))
      } else {
        res.end(JSON.stringify({ name: "studio", registration: reg1 }))
      }
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const runner = join(dir, "run.mjs")
  writeFileSync(runner, `
    import { writeFileSync } from "node:fs"
    let parseCount = 0
    const origParse = JSON.parse
    JSON.parse = function(s, ...rest) {
      parseCount++
      return origParse.call(this, s, ...rest)
    }
    const { runPoolClaude } = await import(${JSON.stringify(moduleUrl)})
    let code = 0
    let errorMessage = ""
    try {
      code = await runPoolClaude(process.argv[2], ["--output-format", "stream-json", "--input-format", "stream-json"], {
        HOME: process.argv[2], PATH: process.argv[3],
      })
    } catch (error) {
      code = 1
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    writeFileSync(process.argv[4], JSON.stringify({ code, parseCount, errorMessage }))
    process.exitCode = code
  `)

  async function runSdkScenario(claudeScript: string, stdinFrames: object[], waitForInitReply = false) {
    const statsFile = join(dir, `stats-${Math.random().toString(16).slice(2)}.json`)
    writeFileSync(join(bin, "claude"), `#!/usr/bin/env node\n${claudeScript}`, { mode: 0o700 })
    const child = spawn(process.execPath, [runner, dir, `${bin}:${process.env.PATH ?? ""}`, statsFile], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let initReplied!: () => void
    const initReply = new Promise<void>(resolve => { initReplied = resolve })
    child.stdout.on("data", chunk => {
      stdout += chunk
      if (stdout.includes('"control_response"')) initReplied()
    })
    child.stderr.on("data", chunk => { stderr += chunk })
    if (waitForInitReply) {
      child.stdin.write(JSON.stringify(stdinFrames[0]) + "\n")
      await initReply
      for (const frame of stdinFrames.slice(1)) child.stdin.write(JSON.stringify(frame) + "\n")
    } else {
      for (const frame of stdinFrames) child.stdin.write(JSON.stringify(frame) + "\n")
      child.stdin.end()
    }
    const [code] = await once(child, "close")
    child.stdin.end()
    return { code, stdout, stderr, stats: JSON.parse(readFileSync(statsFile, "utf8")) as { code: number, parseCount: number, errorMessage: string } }
  }

  // 1. Heavy stream_event / tool_progress / user stdout echoes skip JSON.parse and forward byte-for-byte.
  const payloadLines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s-fast", model: "claude-opus-5-5" }),
    ...Array.from({ length: 120 }, (_, i) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { text: `t${i}` } } })),
    ...Array.from({ length: 15 }, (_, i) => JSON.stringify({ type: "tool_progress", tool_use_id: `tu_${i}`, elapsed_time_seconds: i })),
    JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu_0", name: "Read", input: {} }] } }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: "x".repeat(8192) }] } })),
    JSON.stringify({ type: "result", subtype: "success", session_id: "s-fast", is_error: false, num_turns: 1 }),
  ]
  const heavy = await runSdkScenario(
    `for (const line of ${JSON.stringify(payloadLines)}) console.log(line)\n`,
    [{ type: "user", message: { role: "user", content: "hi" } }],
  )
  assert.equal(heavy.code, 0)
  assert.equal(heavy.stdout, payloadLines.join("\n") + "\n")
  // Only init, assistant, result, stdin user, and control responses should be parsed — never the 145 noise/echo lines.
  assert.ok(heavy.stats.parseCount <= 15, `expected <= 15 JSON.parse calls, got ${heavy.stats.parseCount}`)

  // 2. stream_event still clears unanswered so a later 429 result does not hand off.
  handoffs = 0
  const afterStream = await runSdkScenario(`
    import { createInterface } from "node:readline"
    if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0) }
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "control_request") {
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }))
      } else if (f.type === "user") {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-stream", model: "claude-opus-5-5" }))
        console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { text: "partial" } } }))
        console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }))
        console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-stream", num_turns: 1 }))
        break
      }
    }
  `, [
    { type: "control_request", request_id: "init-1", request: { subtype: "initialize" } },
    { type: "user", message: { role: "user", content: "hi" } },
  ], true)
  assert.equal(afterStream.code, 0)
  assert.equal(handoffs, 0)
  assert.match(afterStream.stdout, /"api_error_status":429/)

  // 3. A user stdout frame with parent_tool_use_id while unanswered=true still clears unanswered (no false handoff).
  const countFile = join(dir, "launches-user-parent")
  const userParent = await runSdkScenario(`
    import { appendFileSync } from "node:fs"
    import { createInterface } from "node:readline"
    if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0) }
    appendFileSync(${JSON.stringify(countFile)}, "1\\n")
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "control_request") {
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }))
      } else if (f.type === "user") {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-parent", model: "claude-opus-5-5" }))
        console.log(JSON.stringify({ type: "user", parent_tool_use_id: "tu_parent", message: { role: "user", content: "sub" } }))
        console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }))
        console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-parent", num_turns: 1 }))
        break
      }
    }
  `, [
    { type: "control_request", request_id: "init-1", request: { subtype: "initialize" } },
    { type: "user", message: { role: "user", content: "hi" } },
  ], true)
  assert.equal(userParent.code, 0)
  assert.equal(readFileSync(countFile, "utf8").trim().split("\n").length, 1)

  // 4. stream_event arriving while restoring SDK configuration still fails restore.
  const restoreCounter = join(dir, "launches-restore")
  const restoreFail = await runSdkScenario(`
    import { appendFileSync, existsSync, readFileSync } from "node:fs"
    import { createInterface } from "node:readline"
    if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0) }
    const n = existsSync(${JSON.stringify(restoreCounter)}) ? readFileSync(${JSON.stringify(restoreCounter)}, "utf8").trim().split("\\n").length + 1 : 1
    appendFileSync(${JSON.stringify(restoreCounter)}, n + "\\n")
    if (n === 2) {
      const early = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", text: "x".repeat(300_000) } })
      await new Promise(resolve => process.stdout.write(early + "\\n", resolve))
      process.exit(0)
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "control_request") {
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }))
      } else if (f.type === "user") {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-restore", model: "claude-opus-5-5" }))
        console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }))
        console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-restore", num_turns: 1 }))
        break
      }
    }
  `, [
    { type: "control_request", request_id: "init-1", request: { subtype: "initialize" } },
    { type: "user", message: { role: "user", content: "hi" } },
  ], true)
  assert.equal(restoreFail.code, 1)
  assert.equal(handoffs, 1)
  assert.match(restoreFail.stats.errorMessage, /resumed the SDK turn before restoring/)
  assert.match(restoreFail.stdout, /"api_error_status":429/)

  // 5. One-shot printClaude also skips JSON.parse on stream_event/tool_progress/user while reporting rate limits.
  const parseSpy = t.mock.method(JSON, "parse")
  const limited = await reportedLimits(t, "claude-opus-5-5", [
    ...Array.from({ length: 40 }, (_, i) => ({ type: "stream_event", event: { delta: { text: `d${i}` } } })),
    ...Array.from({ length: 5 }, (_, i) => ({ type: "tool_progress", elapsed_time_seconds: i })),
    ...Array.from({ length: 5 }, () => ({ type: "user", message: { role: "user", content: "echo" } })),
    rejected("seven_day"),
    limitedResult,
  ])
  assert.deepEqual(limited, [{ event: "limited", registration, reset, rateLimitType: "seven_day" }])
  assert.ok(parseSpy.mock.callCount() < 20, `expected < 20 JSON.parse calls in printClaude, got ${parseSpy.mock.callCount()}`)
})

test("route node:net client handles Content-Length, chunked, large payloads, non-200, timeout, ENOENT, and truncated responses", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-net-route-"))
  const socket = join(dir, "control.sock")
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. Missing socket -> ENOENT
  await assert.rejects(route(dir, { model: "sonnet" }), {
    message: /^Teleproxy control socket unavailable \(ENOENT\)/,
  })

  // 2. Normal Content-Length JSON (with multi-byte UTF-8) and large response (>256 KB)
  let handler: (reqBody: string, res: ServerResponse) => void = (_body, res) => {
    res.end(JSON.stringify({ name: "studio", message: "café — 日本語 🚀" }))
  }
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => handler(body, res))
  })
  server.listen(socket)
  await once(server, "listening")
  t.after(() => server.close())

  const normal = await route(dir, { model: "sonnet", actor: "kind=person; note=café" })
  assert.deepEqual(normal, { name: "studio", message: "café — 日本語 🚀" })

  // 3. Transfer-Encoding: chunked (multi-chunk, including UTF-8 split across chunks)
  handler = (_body, res) => {
    res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" })
    const raw = Buffer.from(JSON.stringify({ name: "chunked", text: "€".repeat(2000) }))
    res.write(raw.subarray(0, 17))
    res.write(raw.subarray(17, 19)) // splits a 3-byte UTF-8 character across chunk boundary
    res.write(raw.subarray(19, 1000))
    res.end(raw.subarray(1000))
  }
  const chunked = await route(dir, { model: "opus" })
  assert.equal(chunked.name, "chunked")
  assert.equal(chunked.text, "€".repeat(2000))

  // 4. Large Content-Length JSON response (>256 KB)
  const bigPayload = "x".repeat(300_000)
  handler = (_body, res) => {
    const encoded = Buffer.from(JSON.stringify({ name: "large", blob: bigPayload }))
    res.writeHead(200, { "content-type": "application/json", "content-length": String(encoded.byteLength) })
    res.end(encoded)
  }
  const large = await route(dir, { model: "opus" })
  assert.equal(large.name, "large")
  assert.equal(large.blob, bigPayload)

  // 5. Non-200 status
  handler = (_body, res) => {
    res.writeHead(503, { "content-type": "application/json" }).end("{}")
  }
  await assert.rejects(route(dir, { model: "opus" }), {
    message: /^Teleproxy refused Claude rotation \(HTTP 503\)/,
  })

  // 6. Real timeout
  handler = () => {
    // Deliberately stall without answering.
  }
  await assert.rejects(route(dir, { model: "opus" }, 60), {
    message: "Timed out after 0.06s waiting for Teleproxy to select a Claude account",
  })

  // 7. Raw Unix socket edge cases: chunk extensions + trailers, truncated Content-Length, truncated chunked
  server.closeAllConnections()
  server.close()
  await once(server, "close")
  rmSync(socket, { force: true })

  let rawResponse = ""
  const rawServer = createNetServer(conn => {
    conn.once("data", () => {
      conn.end(rawResponse)
    })
  })
  rawServer.listen(socket)
  await once(rawServer, "listening")
  t.after(() => rawServer.close())

  const body = JSON.stringify({ name: "trailer-ok" })
  rawResponse = `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)};ext=1\r\n${body}\r\n0\r\nX-Trailer: yes\r\n\r\n`
  assert.deepEqual(await route(dir, { model: "opus" }), { name: "trailer-ok" })

  rawResponse = "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{\"name\":\"cut\""
  await assert.rejects(route(dir, { model: "opus" }), {
    message: "Teleproxy control socket failed (ECONNRESET)",
  })

  rawResponse = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"a\":\r\n"
  await assert.rejects(route(dir, { model: "opus" }), {
    message: "Teleproxy control socket failed (ECONNRESET)",
  })
})

test("supportsHandoff refreshes a stable shim after five minutes and respects version overrides immediately", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-shim-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "claude"), '#!/bin/sh\necho "$CLAUDE_VERSION"\n', { mode: 0o700 })
  const check = (version: string) => supportsHandoff({ PATH: dir, CLAUDE_VERSION: version }, dir)
  assert.equal(await check("2.1.302"), true)
  assert.equal(await check("2.1.100"), false)

  const target = join(dir, "version")
  writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat "${target}"\n`)
  const env = { PATH: dir + ":/bin" }
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  writeFileSync(target, "2.1.100")
  assert.equal(await supportsHandoff(env, dir), false)
  writeFileSync(target, "2.1.302")
  now += 5 * 60_000
  assert.equal(await supportsHandoff(env, dir), true)
})

test("supportsHandoff persists version cache across cold processes, invalidates on binary change, bounds entries, and recovers from corruption", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-version-cache-"))
  const bin = join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const callsFile = join(dir, "version-calls")
  const claudeBin = join(bin, "claude")
  const writeClaude = (version: string) => {
    writeFileSync(claudeBin, `#!/bin/sh\necho 1 >> ${JSON.stringify(callsFile)}\necho "${version} (Claude Code)"\n`, { mode: 0o700 })
  }
  writeClaude("2.1.302")

  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const runColdCheck = (pathEnv: string) => promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { supportsHandoff } = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(String(await supportsHandoff(process.env, ${JSON.stringify(dir)})))`,
    ],
    { env: { PATH: pathEnv }, timeout: 10_000 },
  )

  const envPath = `${bin}:${process.env.PATH ?? ""}`
  const cachePath = join(dir, ".claude-version-cache.json")

  // First cold process spawns claude --version once and persists 0o600 cache file.
  assert.equal((await runColdCheck(envPath)).stdout, "true")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 1)
  assert.equal(statSync(cachePath).mode & 0o777, 0o600)

  // Second cold process hits disk cache: 0 additional spawns!
  assert.equal((await runColdCheck(envPath)).stdout, "true")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 1)

  // Updating binary mtime/content invalidates cache immediately in both cold and warm processes.
  writeClaude("2.1.301")
  const nextTime = new Date(Date.now() + 5000)
  utimesSync(claudeBin, nextTime, nextTime)
  assert.equal((await runColdCheck(envPath)).stdout, "false")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 2)

  // Cached false also avoids spawning again.
  assert.equal((await runColdCheck(envPath)).stdout, "false")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 2)

  // Upgrading back to 2.1.302 with a new mtime flips back to true immediately.
  writeClaude("2.1.302")
  const upgradeTime = new Date(Date.now() + 10_000)
  utimesSync(claudeBin, upgradeTime, upgradeTime)
  assert.equal((await runColdCheck(envPath)).stdout, "true")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 3)

  // Corrupt cache JSON recovers cleanly and rewrites valid JSON.
  writeFileSync(cachePath, "{corrupt json", { mode: 0o600 })
  assert.equal((await runColdCheck(envPath)).stdout, "true")
  assert.equal(readFileSync(callsFile, "utf8").trim().split("\n").length, 4)
  assert.equal(typeof JSON.parse(readFileSync(cachePath, "utf8")), "object")

  // Cache stays bounded to at most 8 binary paths.
  for (let i = 0; i < 10; i++) {
    const extraBin = join(dir, `bin-${i}`)
    mkdirSync(extraBin, { recursive: true })
    writeFileSync(join(extraBin, "claude"), '#!/bin/sh\necho "2.1.305 (Claude Code)"\n', { mode: 0o700 })
    assert.equal(await supportsHandoff({ PATH: `${extraBin}:${process.env.PATH ?? ""}` }, dir), true)
  }
  const entries = JSON.parse(readFileSync(cachePath, "utf8"))
  assert.equal(Object.keys(entries).length, 8)
})

test("runPoolClaude forwards safe UUID sessionId on --resume and omits it for non-UUIDs or --continue", async t => {
  const { home, listen, launch, bodies } = fixture(t)
  await listen(res => res.end(JSON.stringify({ name: "studio", registration: "test" })))

  const uuid = randomUUID()
  await launch(["-p", "--resume", uuid, "hi"])
  await launch(["-p", "--resume", "not-a-uuid", "hi"])
  await launch(["-p", "--continue", "hi"])

  const parsed = bodies.map(b => JSON.parse(b))
  assert.equal(parsed[0].sessionId, uuid)
  assert.equal(parsed[0].key, hash("session", uuid))
  assert.equal(parsed[1].sessionId, undefined)
  assert.equal(parsed[2].sessionId, undefined)
  assert.ok(readFileSync(join(home, "launches"), "utf8").includes(uuid))
})

test("claude-launch.mjs defers node:child_process, node:events, node:util, and node:http on lightweight import and route", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-lazy-imports-"))
  const server = createServer((_req, res) => res.end(JSON.stringify({ name: "studio", registration: "test" })))
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const script = `
    import { registerHooks } from "node:module"
    const loaded = new Set()
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith("node:")) loaded.add(specifier)
        return nextResolve(specifier, context)
      },
    })
    const { route } = await import(${JSON.stringify(moduleUrl)})
    const afterImport = [...loaded]
    await route(${JSON.stringify(dir)}, { model: "sonnet" })
    const afterRoute = [...loaded]
    process.stdout.write(JSON.stringify({ afterImport, afterRoute }))
  `
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 })
  const { afterImport, afterRoute } = JSON.parse(stdout)
  for (const mod of ["node:child_process", "node:events", "node:util", "node:http", "node:net"]) {
    assert.equal(afterImport.includes(mod), false, `expected ${mod} not loaded at top-level`)
  }
  assert.equal(afterRoute.includes("node:net"), true)
  for (const mod of ["node:child_process", "node:events", "node:util", "node:http"]) {
    assert.equal(afterRoute.includes(mod), false, `expected ${mod} not loaded during route()`)
  }
})

test("sdkSession buffer-stream handles split prefixes, split UTF-8, mixed CRLF/LF, coalescing, EOF carry, held/restoring, async prepare ordering, backpressure, and stdin fast-path", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-sdk-buffer-edge-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })

  const reg1 = "a".repeat(64)
  const reg2 = "b".repeat(64)
  let handoffs = 0
  let probeDelayMs = 0
  let allowHandoff = false
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      if (payload.event) res.end("{}")
      else if (payload.handoff && payload.probe) {
        const reply = allowHandoff
          ? JSON.stringify({ registration: reg2, transcript: join(dir, "session.jsonl") })
          : JSON.stringify({})
        if (probeDelayMs > 0) setTimeout(() => res.end(reply), probeDelayMs)
        else res.end(reply)
      } else if (payload.handoff) {
        handoffs++
        res.end(JSON.stringify({ name: "studio", registration: reg2, transcript: join(dir, "session.jsonl") }))
      } else {
        res.end(JSON.stringify({ name: "studio", registration: reg1 }))
      }
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const runner = join(dir, "run.mjs")
  writeFileSync(runner, `
    import { writeFileSync } from "node:fs"
    let parseCount = 0
    const origParse = JSON.parse
    JSON.parse = function(s, ...rest) {
      parseCount++
      return origParse.call(this, s, ...rest)
    }
    let writeCount = 0
    let corkedWrites = 0
    let drains = 0
    process.stdout.on("drain", () => { drains++ })
    const throttleWrites = new Set(process.env.THROTTLE_WRITES ? process.env.THROTTLE_WRITES.split(",").map(Number) : [])
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = function(chunk, encoding, cb) {
      if (process.stdout.writableCorked) corkedWrites++
      else if (process.stdout.writableNeedDrain) throw new Error("advanced to next line before drain")
      writeCount++
      const idx = writeCount
      const res = origWrite(chunk, encoding, cb)
      if (throttleWrites.has(idx)) {
        setTimeout(() => process.stdout.emit("drain"), 15)
        return false
      }
      return res
    }
    const { runPoolClaude } = await import(${JSON.stringify(moduleUrl)})
    let code = 0
    let errorMessage = ""
    try {
      code = await runPoolClaude(process.argv[2], ["--output-format", "stream-json", "--input-format", "stream-json"], {
        HOME: process.argv[2], PATH: process.argv[3],
      })
    } catch (error) {
      code = 1
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    writeFileSync(process.argv[4], JSON.stringify({ code, parseCount, writeCount, corkedWrites, drains, errorMessage }))
    process.exitCode = code
  `)

  async function runScenario(
    claudeScript: string,
    stdinChunks: Array<Buffer | string>,
    options: { throttleWrites?: string, waitForInitReply?: boolean } = {},
  ) {
    const statsFile = join(dir, `stats-${Math.random().toString(16).slice(2)}.json`)
    writeFileSync(join(bin, "claude"), `#!/usr/bin/env node\n${claudeScript}`, { mode: 0o700 })
    const child = spawn(process.execPath, [runner, dir, `${bin}:${process.env.PATH ?? ""}`, statsFile], {
      env: { ...process.env, ...(options.throttleWrites ? { THROTTLE_WRITES: options.throttleWrites } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdoutChunks: Buffer[] = []
    let stderr = ""
    let initReplied!: () => void
    const initReply = new Promise<void>(resolve => { initReplied = resolve })
    child.stdout.on("data", chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutChunks.push(buf)
      if (buf.includes('"control_response"')) initReplied()
    })
    child.stderr.on("data", chunk => { stderr += chunk })
    if (options.waitForInitReply) {
      child.stdin.write(stdinChunks[0])
      await initReply
      for (const chunk of stdinChunks.slice(1)) child.stdin.write(chunk)
    } else {
      for (const chunk of stdinChunks) {
        child.stdin.write(chunk)
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      child.stdin.end()
    }
    const [code] = await once(child, "close")
    child.stdin.end()
    const stats = JSON.parse(readFileSync(statsFile, "utf8"))
    const bytes = Buffer.concat(stdoutChunks)
    return {
      code,
      bytes,
      get stdout() { return bytes.toString("utf8") },
      stderr,
      parseCount: Number(stats.parseCount),
      writeCount: Number(stats.writeCount),
      corkedWrites: Number(stats.corkedWrites),
      drains: Number(stats.drains),
      errorMessage: String(stats.errorMessage),
    }
  }

  // 1. Split prefix, split multi-byte UTF-8 (fast & slow path), split CRLF, mixed CRLF/LF, coalesced batch, EOF carry, and stdin raw-Buffer fast-path.
  const batchLines = Array.from({ length: 120 }, (_, i) =>
    JSON.stringify({ type: "stream_event", event: { delta: { text: `b${i}` } } }),
  )
  const splitUtf8Fast = JSON.stringify({ type: "stream_event", event: { delta: { text: "café 🚀 日本語" } } })
  const splitUtf8Slow = JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "héllo 🚀" }] } })
  const splitPrefixLine = JSON.stringify({ type: "stream_event", event: { delta: { text: "split-prefix" } } })
  const crlfSplitLine = JSON.stringify({ type: "stream_event", event: { delta: { text: "crlf-split" } } })
  const crlfInline1 = JSON.stringify({ type: "stream_event", event: { delta: { text: "crlf-inline" } } })
  const lfAfterCrlf = JSON.stringify({ type: "stream_event", event: { delta: { text: "lf-after" } } })
  const initLine = JSON.stringify({ type: "system", subtype: "init", session_id: "s-edge", model: "claude-opus-5-5" })
  const eofCarryLine = JSON.stringify({ type: "result", subtype: "success", session_id: "s-edge", is_error: false, num_turns: 1 })

  const edge = await runScenario(`
    const fastBuf = Buffer.from(${JSON.stringify(splitUtf8Fast + "\n")})
    const rocketIdx = fastBuf.indexOf(Buffer.from("🚀"))
    const slowBuf = Buffer.from(${JSON.stringify(splitUtf8Slow + "\n")})
    const slowRocketIdx = slowBuf.indexOf(Buffer.from("🚀"))
    const prefixBuf = Buffer.from(${JSON.stringify(splitPrefixLine + "\n")})
    const chunks = [
      Buffer.from(${JSON.stringify(initLine + "\r\n")}),
      prefixBuf.subarray(0, 12),
      prefixBuf.subarray(12),
      fastBuf.subarray(0, rocketIdx + 2),
      fastBuf.subarray(rocketIdx + 2),
      slowBuf.subarray(0, slowRocketIdx + 1),
      slowBuf.subarray(slowRocketIdx + 1),
      Buffer.from(${JSON.stringify(crlfSplitLine + "\r")}),
      Buffer.from(${JSON.stringify("\n" + crlfInline1 + "\r\n" + lfAfterCrlf + "\n")}),
      Buffer.from(${JSON.stringify(batchLines.join("\n") + "\n")}),
      Buffer.from(${JSON.stringify(eofCarryLine)}),
    ]
    for (const chunk of chunks) {
      process.stdout.write(chunk)
      await new Promise(resolve => setTimeout(resolve, 4))
    }
  `, [
    Buffer.from(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\r\n"),
    // Busy giant user frame and control_response split across chunks must skip JSON.parse on stdin.
    Buffer.from('{"type":"user","message":{"role":"user","content":"' + "z".repeat(40_000)),
    Buffer.from("z".repeat(40_000) + '"}}\r\n'),
    Buffer.from('{"type":"control_response","response":{"subtype":"success","request_id":"ignored","response":{}}}\n'),
  ])
  assert.equal(edge.code, 0)
  const expectedEdge = [
    initLine,
    splitPrefixLine,
    splitUtf8Fast,
    splitUtf8Slow,
    crlfSplitLine,
    crlfInline1,
    lfAfterCrlf,
    ...batchLines,
    eofCarryLine,
  ].join("\n") + "\n"
  assert.equal(edge.stdout, expectedEdge)
  assert.ok(!edge.stdout.includes("\r"), "expected all CRLF normalized to LF")
  assert.ok(!edge.stdout.includes("\uFFFD"), "expected zero corrupted UTF-8 replacement characters")
  assert.ok(edge.parseCount <= 15, `expected <= 15 JSON.parse calls, got ${edge.parseCount}`)
  assert.ok(edge.writeCount <= 25, `expected coalesced writes (<= 25), got ${edge.writeCount}`)

  // 2. Restoring completes and the fast path resumes in the same chunk, before a fragmented user echo.
  allowHandoff = true
  probeDelayMs = 0
  handoffs = 0
  const heldCounter = join(dir, "launches-held-restore")
  const heldAndRestore = await runScenario(`
    import { appendFileSync, existsSync, readFileSync } from "node:fs"
    import { createInterface } from "node:readline"
    if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0) }
    const n = existsSync(${JSON.stringify(heldCounter)}) ? readFileSync(${JSON.stringify(heldCounter)}, "utf8").trim().split("\\n").length + 1 : 1
    appendFileSync(${JSON.stringify(heldCounter)}, n + "\\n")
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "control_request") {
        if (n === 2) {
          // Reply to restore control_request + immediately emit stream_event + result in the SAME chunk.
          const combined = [
            JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }),
            JSON.stringify({ type: "stream_event", event: { delta: { text: "after-restore-same-chunk" } } }),
            JSON.stringify({ type: "user", text: "u".repeat(300_000) }),
            JSON.stringify({ type: "result", subtype: "success", session_id: "s-hr", is_error: false, num_turns: 1 }),
          ].join("\\n") + "\\n"
          process.stdout.write(combined, () => process.exit(0))
          break
        }
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }))
      } else if (f.type === "user") {
        // Emit held rate_limit_event + result + trailing stream_event in ONE single chunk; handoff must drop trailing line.
        const combined = [
          JSON.stringify({ type: "system", subtype: "init", session_id: "s-hr", model: "claude-opus-5-5" }),
          JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }),
          JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-hr", num_turns: 1 }),
          JSON.stringify({ type: "stream_event", event: { delta: { text: "must-be-dropped-after-handoff" } } }),
        ].join("\\n") + "\\n"
        process.stdout.write(combined)
        break
      }
    }
  `, [
    JSON.stringify({ type: "control_request", request_id: "init-1", request: { subtype: "initialize" } }) + "\n",
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n",
  ], { waitForInitReply: true })
  assert.equal(heldAndRestore.code, 0)
  assert.equal(handoffs, 1)
  assert.ok(heldAndRestore.stdout.includes("after-restore-same-chunk"))
  assert.ok(heldAndRestore.stdout.includes("u".repeat(300_000)))
  assert.ok(!heldAndRestore.stdout.includes("rate_limit_event"))
  assert.ok(heldAndRestore.corkedWrites > 1)
  assert.ok(!heldAndRestore.stdout.includes("must-be-dropped-after-handoff"))

  // 3. Flush a held rate limit before both single-chunk and fragmented progress.
  allowHandoff = false
  probeDelayMs = 0
  const runHeld = (size: number) => runScenario(`
    import { createInterface } from "node:readline"
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "user") {
        const combined = [
          JSON.stringify({ type: "system", subtype: "init", session_id: "s-held", model: "claude-opus-5-5" }),
          JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }),
          JSON.stringify({ type: "stream_event", event: { delta: { text: "p".repeat(${size}) } } }),
          JSON.stringify({ type: "stream_event", event: { delta: { text: "coalesced-next" } } }),
          JSON.stringify({ type: "result", subtype: "success", session_id: "s-held", is_error: false, num_turns: 1 }),
        ].join("\\n") + "\\n"
        process.stdout.write(combined)
        break
      }
    }
  `, [JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n"])
  for (const size of [12, 300_000]) {
    const heldFlush = await runHeld(size)
    assert.equal(heldFlush.code, 0)
    const heldLines = heldFlush.stdout.trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(
      heldLines.map(frame => frame.type),
      ["system", "rate_limit_event", "stream_event", "stream_event", "result"],
    )
    assert.equal(heldLines[2].event.delta.text, "p".repeat(size))
  }

  // 4. Mid-chunk async prepare() ordering when prepare() is delayed and returns false (must NOT reorder trailing lines).
  allowHandoff = false
  probeDelayMs = 45
  const ordered = await runScenario(`
    const combined = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-order", model: "claude-opus-5-5" }),
      JSON.stringify({ type: "stream_event", event: { step: 0 } }),
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }),
      JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-order", num_turns: 1 }),
      JSON.stringify({ type: "stream_event", event: { step: 1 } }),
      JSON.stringify({ type: "system", subtype: "after_result" }),
    ].join("\\n") + "\\n"
    process.stdout.write(combined)
  `, [JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n"])
  assert.equal(ordered.code, 0)
  const orderedFrames = ordered.stdout.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(
    orderedFrames.map(frame => frame.type === "stream_event" ? `stream:${frame.event.step}` : frame.subtype ? `${frame.type}:${frame.subtype}` : frame.type),
    ["system:init", "stream:0", "rate_limit_event", "result", "stream:1", "system:after_result"],
  )

  // 5. Backpressure (stdout.write returning false on multiple writes) + queued chunks + EOF carry.
  probeDelayMs = 0
  const bpLines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s-bp", model: "claude-opus-5-5" }),
    ...Array.from({ length: 80 }, (_, i) => JSON.stringify({ type: "stream_event", event: { i } })),
    JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [] } }),
    ...Array.from({ length: 80 }, (_, i) => JSON.stringify({ type: "stream_event", event: { i: i + 80 } })),
    JSON.stringify({ type: "result", subtype: "success", session_id: "s-bp", is_error: false, num_turns: 1 }),
  ]
  const bp = await runScenario(`
    const all = ${JSON.stringify(bpLines)}
    process.stdout.write(all.slice(0, 41).join("\\n") + "\\n" + all[41].slice(0, 15))
    await new Promise(resolve => setTimeout(resolve, 2))
    process.stdout.write(all[41].slice(15) + "\\r\\n" + all.slice(42, 120).join("\\n") + "\\n")
    await new Promise(resolve => setTimeout(resolve, 2))
    process.stdout.write(all.slice(120, -1).join("\\n") + "\\n" + all.at(-1))
  `, [JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n"], { throttleWrites: "1,2,4" })
  assert.equal(bp.code, 0)
  assert.equal(bp.stdout, bpLines.join("\n") + "\n")

  // 6. A large echo crosses the high-water mark. Resume in the same chunk and flush the unterminated tail.
  const large = await runScenario(`
    process.stdout.write('{"type":"user","text":"' + "x".repeat(10_000_000) + '🚀"}\\n')
    await new Promise(resolve => process.stdout.write('{"type":"tool_progress","text":"' + "y".repeat(300_000) + '"}\\r', resolve))
    await new Promise(resolve => setTimeout(resolve, 10))
    process.stdout.write('\\n{"type":"stream_event","text":"尾"}')
  `, [])
  assert.equal(large.code, 0, large.errorMessage)
  const expected = Buffer.from('{"type":"user","text":"' + "x".repeat(10_000_000) + '🚀"}\n'
    + '{"type":"tool_progress","text":"' + "y".repeat(300_000) + '"}\n{"type":"stream_event","text":"尾"}\n')
  assert.ok(large.bytes.equals(expected))
  assert.ok(large.corkedWrites > 1)
  assert.ok(large.drains > 0)
})

test("printClaude non-live skips >64 KB oversized lines without decoding and still observes subsequent rate_limit_event, result, and split UTF-8 lines", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-print-oversized-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })

  const events: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      events.push(payload)
      if (payload.event) res.end("{}")
      else res.end(JSON.stringify({ name: "studio", registration }))
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const subagentLine = JSON.stringify({
    type: "system",
    subtype: "task_updated",
    patch: {
      status: "failed",
      error: "🚀 Agent terminated: model sent to the API: claude-sonnet-5-5",
    },
  })
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
    const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s-big", model: "claude-opus-5-5" }) + "\\n"
    process.stdout.write(init)
    // Emit a 300 KB oversized line across multiple chunks.
    process.stdout.write('{"type":"assistant","blob":"')
    const block = Buffer.alloc(65536, 0x78)
    for (let i = 0; i < 5; i++) process.stdout.write(block)
    process.stdout.write('"}\\n')
    // Follow immediately with an unnamed rate_limit_event + split UTF-8 task_updated line + account rate_limit_event + 429 result.
    process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day_new_model" } }) + "\\n")
    const utf8Buf = Buffer.from(${JSON.stringify(subagentLine + "\n")})
    const rocket = utf8Buf.indexOf(Buffer.from("🚀"))
    process.stdout.write(utf8Buf.subarray(0, rocket + 2))
    await new Promise(resolve => setTimeout(resolve, 5))
    process.stdout.write(utf8Buf.subarray(rocket + 2))
    process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day" } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-big" }))
  `, { mode: 0o700 })

  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH ?? ""}` }
  // Capture the output. GitHub's runner needs over a minute to log a 300 KB line.
  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { runPoolClaude } from ${JSON.stringify(moduleUrl)}
    process.exitCode = await runPoolClaude(${JSON.stringify(dir)}, ["-p", "--output-format", "stream-json", "--model", "claude-opus-5-5", "hi"], process.env)
  `], { env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })
  assert.ok(stdout.includes('{"type":"assistant","blob":"' + "x".repeat(5 * 65_536) + '"}\n'))
  const limited = events.filter(e => e.event === "limited")
  assert.deepEqual(limited, [
    { event: "limited", registration, reset, model: "claude-sonnet-5-5" },
    { event: "limited", registration, reset, rateLimitType: "seven_day" },
  ])
})

test("sdkSession assistant and stdin user raw-byte fast paths skip giant JSON.parse while preserving bad-condition fallbacks", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-sdk-fastpath-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })

  const reg1 = "e".repeat(64)
  const reg2 = "f".repeat(64)
  const events: Array<Record<string, unknown>> = []
  let allowHandoff = true
  let handoffs = 0

  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      events.push(payload)
      if (payload.event) {
        res.end("{}")
      } else if (payload.probe) {
        res.end(allowHandoff
          ? JSON.stringify({ registration: reg2, transcript: join(dir, "session.jsonl") })
          : JSON.stringify({}))
      } else if (payload.handoff) {
        handoffs++
        res.end(JSON.stringify({ name: "studio", registration: reg2, transcript: join(dir, "session.jsonl") }))
      } else {
        res.end(JSON.stringify({ name: "studio", registration: reg1 }))
      }
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const moduleUrl = new URL("../src/claude-launch.mjs", import.meta.url).href
  const runner = join(dir, "run.mjs")
  writeFileSync(runner, `
    import { writeFileSync } from "node:fs"
    let parseCount = 0
    const origParse = JSON.parse
    JSON.parse = function(s, ...rest) {
      parseCount++
      return origParse.call(this, s, ...rest)
    }
    const { runPoolClaude } = await import(${JSON.stringify(moduleUrl)})
    let code = 0
    try {
      code = await runPoolClaude(process.argv[2], ["--output-format", "stream-json", "--input-format", "stream-json"], {
        HOME: process.argv[2], PATH: process.argv[3],
      })
    } catch {
      code = 1
    }
    writeFileSync(process.argv[4], JSON.stringify({ code, parseCount }))
    process.exitCode = code
  `)

  async function runCase(
    claudeScript: string,
    stdinLines: string[],
    options: { waitForInitReply?: boolean } = {},
  ) {
    events.length = 0
    handoffs = 0
    const statsFile = join(dir, `stats-${Math.random().toString(16).slice(2)}.json`)
    writeFileSync(join(bin, "claude"), `#!/usr/bin/env node\n${claudeScript}`, { mode: 0o700 })
    const child = spawn(process.execPath, [runner, dir, `${bin}:${process.env.PATH ?? ""}`, statsFile], {
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdoutChunks: Buffer[] = []
    let initReplied!: () => void
    const initReply = new Promise<void>(resolve => { initReplied = resolve })
    child.stdout.on("data", chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutChunks.push(buf)
      if (buf.includes('"control_response"')) initReplied()
    })
    if (options.waitForInitReply) {
      child.stdin.write(stdinLines[0])
      await initReply
      for (const line of stdinLines.slice(1)) child.stdin.write(line)
    } else {
      for (const line of stdinLines) child.stdin.write(line)
      child.stdin.end()
    }
    const [code] = await once(child, "close")
    child.stdin.end()
    const stats = JSON.parse(readFileSync(statsFile, "utf8"))
    return {
      code,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      parseCount: Number(stats.parseCount),
      events: [...events],
      handoffs,
    }
  }

  // 1. Huge !busy stdin user (parent_tool_use_id: null) + huge assistant frames skip JSON.parse while updating activeModel.
  allowHandoff = false
  const bigPrompt = "A".repeat(250_000)
  const bigReply = "B".repeat(250_000)
  const fastRun = await runCase(`
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-fast", model: "claude-opus-5-5" }),
      JSON.stringify({ type: "stream_event", event: { delta: { text: "ok" } } }),
      JSON.stringify({ type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: ${JSON.stringify(bigReply)} }] }, parent_tool_use_id: null }),
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: ${JSON.stringify(bigReply)} }] } }),
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day_unknown_model" } }),
      JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-fast", num_turns: 1 }),
    ]
    process.stdout.write(lines.join("\\n") + "\\n")
  `, [
    JSON.stringify({ type: "user", message: { role: "user", content: bigPrompt }, parent_tool_use_id: null }) + "\n",
  ])
  assert.equal(fastRun.code, 0)
  assert.ok(fastRun.parseCount <= 12, `expected <= 12 JSON.parse calls, got ${fastRun.parseCount}`)
  const fastLimited = fastRun.events.filter(e => e.event === "limited")
  assert.equal(fastLimited.length, 1)
  assert.equal(fastLimited[0].model, "claude-sonnet-5-5")

  // 2. assistant with rate_limit AFTER 500 KB content falls back to JSON.parse and reports cooldown.
  const rateLimitAfter500k = await runCase(`
    const huge = "x".repeat(520_000)
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-rl", model: "claude-opus-5-5" }),
      JSON.stringify({ type: "stream_event", event: { delta: { text: "start" } } }),
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day_new_model" } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text: huge }] }, error: "rate_limit" }),
      JSON.stringify({ type: "result", is_error: false, session_id: "s-rl", num_turns: 1 }),
    ]
    process.stdout.write(lines.join("\\n") + "\\n")
  `, [
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n",
  ])
  assert.equal(rateLimitAfter500k.code, 0)
  assert.deepEqual(
    rateLimitAfter500k.events.filter(e => e.event === "limited"),
    [{ event: "limited", registration: reg1, reset, model: "claude-opus-5-5" }],
  )

  // 3. assistant with parent_tool_use_id (subagent) must NOT overwrite activeModel.
  const subagentAssistant = await runCase(`
    const huge = "y".repeat(200_000)
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-sub", model: "claude-opus-5-5" }),
      JSON.stringify({ type: "stream_event", event: { delta: { text: "start" } } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: huge }] }, parent_tool_use_id: "toolu_123" }),
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${reset}, rateLimitType: "seven_day_new_model" } }),
      JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s-sub", num_turns: 1 }),
    ]
    process.stdout.write(lines.join("\\n") + "\\n")
  `, [
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n",
  ])
  assert.equal(subagentAssistant.code, 0)
  assert.deepEqual(
    subagentAssistant.events.filter(e => e.event === "limited"),
    [{ event: "limited", registration: reg1, reset, model: "claude-opus-5-5" }],
  )

  // 4. Stdin user bad conditions: parent_tool_use_id: "toolu_123" vs null vs escaped \"role\" vs tail role.
  allowHandoff = true
  const handoffScript = (counterFile: string, frames: object[] = [
    rejected("seven_day"),
    { ...limitedResult, session_id: "s-h", num_turns: 1 },
  ]) => `
    import { appendFileSync, existsSync, readFileSync } from "node:fs"
    import { createInterface } from "node:readline"
    if (process.argv[2] === "--version") { console.log("2.1.302 (Claude Code)"); process.exit(0) }
    // A missed handoff leaves the SDK input open.
    setTimeout(() => process.exit(1), 10_000).unref()
    const n = existsSync(${JSON.stringify(counterFile)}) ? readFileSync(${JSON.stringify(counterFile)}, "utf8").trim().split("\\n").length + 1 : 1
    appendFileSync(${JSON.stringify(counterFile)}, n + "\\n")
    for await (const line of createInterface({ input: process.stdin })) {
      const f = JSON.parse(line)
      if (f.type === "control_request") {
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } }))
        if (n === 2) {
          console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s-h", is_error: false, num_turns: 1 }))
          process.exit(0)
        }
      } else if (f.type === "user") {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-h", model: "claude-opus-5-5" }))
        for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame))
        break
      }
    }
  `
  const initReq = JSON.stringify({ type: "control_request", request_id: "i1", request: { subtype: "initialize" } }) + "\n"

  const subscriptionFailure = [
    { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: subscriptionMessage }] }, error: "billing_error" },
    subscriptionResult,
  ]
  const input = [initReq, JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n"]
  const retry = await runCase(handoffScript(join(dir, "billing"), subscriptionFailure), input, { waitForInitReply: true })
  assert.equal(retry.handoffs, 1)
  assert.ok(!retry.stdout.includes(subscriptionMessage))
  assert.deepEqual(retry.events.filter(e => e.event === "limited"), [{ event: "limited", registration: reg1 }])

  const tool = { type: "assistant", message: { content: [{ type: "tool_use" }] } }
  const stopped = await runCase(handoffScript(join(dir, "after-tool"), [tool, ...subscriptionFailure]), input, { waitForInitReply: true })
  assert.equal(stopped.handoffs, 0)
  assert.ok(stopped.stdout.includes(subscriptionMessage))

  // 4a. parent_tool_use_id: null with huge content -> unanswered=true -> handoff succeeds, skips JSON.parse on user frame.
  const nullParent = await runCase(handoffScript(join(dir, "c-null")), [
    initReq,
    JSON.stringify({ type: "user", message: { role: "user", content: bigPrompt }, parent_tool_use_id: null }) + "\n",
  ], { waitForInitReply: true })
  assert.equal(nullParent.code, 0)
  assert.equal(nullParent.handoffs, 1)

  // 4b. parent_tool_use_id: "toolu_123" -> unanswered=false -> NO handoff.
  const activeParent = await runCase(handoffScript(join(dir, "c-active")), [
    initReq,
    JSON.stringify({ type: "user", message: { role: "user", content: bigPrompt }, parent_tool_use_id: "toolu_123" }) + "\n",
  ], { waitForInitReply: true })
  assert.equal(activeParent.code, 0)
  assert.equal(activeParent.handoffs, 0)

  // 4c. Escaped \"role\":\"user\" inside content with no real role -> unanswered=false -> NO handoff.
  const escapedRole = await runCase(handoffScript(join(dir, "c-esc")), [
    initReq,
    JSON.stringify({ type: "user", message: { content: `${bigPrompt} "role":"user"` }, parent_tool_use_id: null }) + "\n",
  ], { waitForInitReply: true })
  assert.equal(escapedRole.code, 0)
  assert.equal(escapedRole.handoffs, 0)

  // 4d. Real "role":"user" at the tail after huge content -> unanswered=true -> handoff succeeds.
  const tailRole = await runCase(handoffScript(join(dir, "c-tail")), [
    initReq,
    JSON.stringify({ type: "user", message: { content: bigPrompt, role: "user" }, parent_tool_use_id: null }) + "\n",
  ], { waitForInitReply: true })
  assert.equal(tailRole.code, 0)
  assert.equal(tailRole.handoffs, 1)
})

test("indexOfInRange finds only matches that fit inside the range", () => {
  const needle = Buffer.from("needle")
  const buf = Buffer.from("needle--needle--needle")
  assert.equal(indexOfInRange(buf, 0, buf.length, needle), 0)
  assert.equal(indexOfInRange(buf, 8, buf.length, needle), 8, "match at start")
  assert.equal(indexOfInRange(buf, 1, 14, needle), 8, "match ends exactly at end")
  assert.equal(indexOfInRange(buf, 1, 13, needle), -1, "match crosses end")
  assert.equal(indexOfInRange(buf, 1, 7, needle), -1, "match is past end")
  assert.equal(indexOfInRange(buf, 9, 100, needle), 16, "end is past the buffer")
  assert.equal(indexOfInRange(buf, 8, 8, needle), -1, "empty range")
  assert.equal(indexOfInRange(buf, 14, 8, needle), -1, "start is past end")
  assert.equal(indexOfInRange(buf.subarray(8), 0, 6, needle), 0, "offsets are relative to a sliced buffer")
})

test("relay line checks read each line of a chunk on its own and never search past it", t => {
  const assistant = (extra = {}) => JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "text", text: "héllo 🚀" }] }, parent_tool_use_id: null, ...extra })
  const user = (extra = {}) => JSON.stringify({ type: "user", message: { role: "user", content: "日本語" }, parent_tool_use_id: null, ...extra })
  const cases: [string, string | undefined, boolean][] = [
    [assistant(), "claude-opus-5-6", false],
    [user(), undefined, true],
    [assistant({ parent_tool_use_id: "toolu_1" }), undefined, false],
    [user({ parent_tool_use_id: "toolu_1" }), undefined, false],
    // Each of these must not change the answer for the line before it.
    [assistant(), "claude-opus-5-6", false],
    [assistant({ error: "rate_limit" }), undefined, false],
    [user(), undefined, true],
    ["", undefined, false],
    [assistant(), "claude-opus-5-6", false],
  ]
  const chunk = Buffer.from(cases.map(([line]) => line + "\n").join(""))
  let searched = 0
  const indexOf = Buffer.prototype.indexOf
  t.mock.method(Buffer.prototype, "indexOf", function (this: Buffer, ...args: Parameters<typeof indexOf>) {
    searched = Math.max(searched, this.length - (typeof args[1] === "number" ? args[1] : 0))
    return indexOf.apply(this, args)
  })
  let start = 0
  for (const [line, model, prompt] of cases) {
    const end = start + Buffer.byteLength(line)
    searched = 0
    assert.equal(fastAssistantModel(chunk, start, end), model, line)
    assert.equal(fastStdinUser(chunk, start, end), prompt, line)
    assert.ok(searched <= end - start, `searched ${searched} bytes for a line of ${end - start}`)
    start = end + 1
  }
})
