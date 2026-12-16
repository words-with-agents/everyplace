import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { promisify } from "node:util"
import { runPoolClaude } from "../src/claude-launch.mjs"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "claude-launch-"))
  const socket = join(dir, "control.sock")
  const requests: string[] = []
  const server = createServer()
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function listen(reply: (res: ServerResponse) => void) {
    server.on("request", (req, res) => {
      requests.push(`${req.method} ${req.url}`)
      req.resume()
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
  return { dir, home, socket, requests, listen, env, args, launch }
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
  await assert.rejects(runPoolClaude(dir, args, env), { message: "Timed out after 20s waiting for Teleproxy to select a Claude profile" })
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
  let message: string | undefined = "All 2 Claude profiles are out of quota or cooling down. The first one is back in 5 min (Mon 22:17)."
  await listen(res => res.end(JSON.stringify({ error: "no_capacity", message })))
  await assert.rejects(launch(), { code: 1, stderr: message + "\n" })
  message = undefined
  await assert.rejects(launch(), { code: 1, stderr: "No available Claude profile\n" })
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
