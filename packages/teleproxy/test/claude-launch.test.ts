import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { rateLimitModel, runPoolClaude } from "../src/claude-launch.mjs"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "claude-launch-"))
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
  writeFileSync(join(env.PATH, "claude"), '#!/bin/sh\necho "$@" >> "$CLAUDE_CONFIG_DIR/launches"\n', { mode: 0o700 })
  const launch = () => promisify(execFile)(process.execPath, [launcher, ...args], { env, timeout: 30_000 })
  return { dir, home, socket, requests, bodies, launcher, listen, env, args, launch }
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

test("a stalled selection times out without selecting again", async t => {
  const { dir, args, env, listen, requests } = fixture(t)
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  await listen(() => deadline.abort())
  await assert.rejects(runPoolClaude(dir, args, env), { message: "Timed out after 20s waiting for Teleproxy to select a Claude account" })
  assert.deepEqual(timeout.mock.calls[0].arguments, [20_000])
  assert.deepEqual(requests, ["POST /claude"])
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
  let message: string | undefined = "All 2 Claude accounts are out of quota or cooling down. The first one is back in 5 min (Mon 22:17)."
  await listen(res => res.end(JSON.stringify({ error: "no_capacity", message })))
  await assert.rejects(launch(), { code: 1, stderr: message + "\n" })
  message = undefined
  await assert.rejects(launch(), { code: 1, stderr: "No available Claude account\n" })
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

test("rateLimitModel distinguishes model-scoped limits from account-wide limits", () => {
  assert.equal(rateLimitModel({ rateLimitType: "five_hour" }, "claude-fable-5-2"), undefined)
  assert.equal(rateLimitModel({ rateLimitType: "seven_day" }, "claude-fable-5-2"), undefined)
  assert.equal(rateLimitModel({ rateLimitType: "seven_day_opus" }, "claude-sonnet-5-5"), "opus")
  assert.equal(rateLimitModel({
    rateLimitType: "seven_day_overage_included",
    unifiedWindows: {
      seven_day: { status: "allowed" },
      seven_day_overage_included: { status: "rejected" },
    },
  }, "claude-fable-5-2"), "claude-fable-5-2")
  assert.equal(rateLimitModel({
    rateLimitType: "seven_day_overage_included",
    unifiedWindows: {
      seven_day: { status: "rejected" },
      seven_day_overage_included: { status: "rejected" },
    },
  }, "claude-fable-5-2"), undefined)
})

test("printClaude suppresses the bare 429 fallback only for the turn with a rejection event", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-limit-scope-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "studio")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })
  const reset = Math.floor(Date.now() / 1000) + 3600
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-fable-5-2" }))
console.log(JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: ${reset},
    rateLimitType: "seven_day_overage_included",
    unifiedWindows: { seven_day: { status: "allowed" }, seven_day_overage_included: { status: "rejected" } }
  }
}))
const fail = () => console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, session_id: "s1" }))
fail()
fail()
console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: ${reset} } }))
fail()
`, { mode: 0o700 })

  const events: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      events.push(payload)
      if (payload.event) res.end("{}")
      else res.end(JSON.stringify({ name: "studio", registration: "a".repeat(64) }))
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH ?? ""}` }
  const code = await runPoolClaude(dir, ["-p", "--output-format", "stream-json", "--model", "claude-fable-5-2", "hi"], env)
  assert.equal(code, 0)
  const limited = events.filter(e => e.event === "limited")
  const registration = "a".repeat(64)
  assert.deepEqual(limited, [
    { event: "limited", registration, reset, model: "claude-fable-5-2" },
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
