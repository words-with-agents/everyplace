import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

const bin = process.env.EVERYPLACE_TEST_CLI ?? resolve("cli/bin/everyplace.mjs")
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "continuity-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: cwd, EVERYPLACE_T3: join(cwd, "t3") }
  function run(...args) {
    return spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8" })
  }
  return { cwd, env, run }
}

test("context prepares a local excerpt and checks the current snapshot before returning it", t => {
  const { cwd, run } = setup(t)
  const snapshot = { provider: "local", model: "model", sessionId: "session", nativeId: "native", tokenCap: 5,
    messages: [{ role: "user", text: "A long previous message" }, { role: "assistant", text: "done" }] }
  writeFileSync(join(cwd, "state"), JSON.stringify(snapshot))
  const budget = run("context", "state")
  assert.equal(budget.status, 0, budget.stderr)
  assert.equal(JSON.parse(budget.stdout).maxBytes, 20)
  const prepared = run("context", "state", "--prepare")
  assert.equal(prepared.status, 0, prepared.stderr)
  writeFileSync(join(cwd, "summary"), prepared.stdout)
  const apply = () => run("context", "state", "--apply", "summary")
  assert.equal(apply().stdout, "assistant: done\n")
  writeFileSync(join(cwd, "state"), JSON.stringify({ ...snapshot, model: "other" }))
  assert.match(apply().stderr, /stale/)
})

test("handoff proposes through an authenticated T3 agent and keeps the prompt off argv", t => {
  const { cwd, env, run } = setup(t)
  assert.match(run("handoff").stderr, /authenticated/)
  env.PRIVATE_TOKEN = "private"
  env.T3_ACP_MCP_ENDPOINT = "http://localhost.invalid"
  env.T3_ACP_MCP_AUTHORIZATION = "test-only"
  const prompt = "Continue testing.\n$(false)"
  writeFileSync(join(cwd, "next"), prompt)
  writeFileSync(env.EVERYPLACE_T3, `#!/usr/bin/env node
const fs = require("node:fs")
if (process.env.PRIVATE_TOKEN || !process.env.T3_ACP_MCP_AUTHORIZATION) process.exit(1)
fs.writeFileSync("request", JSON.stringify({ args: process.argv.slice(2), body: JSON.parse(fs.readFileSync(0)) }))
console.log(JSON.stringify({ structuredContent: { state: "proposed", environmentId: "machine" } }))
`, { mode: 0o700 })
  const result = run("handoff", "--environment", "machine", "--project", "repo", "--prompt-file", "next")
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { state: "proposed", environmentId: "machine" })
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "request"), "utf8")), {
    args: ["acp-mcp-call", "t3_thread_handoff", "-"],
    body: { environmentId: "machine", projectId: "repo", continuationPrompt: prompt },
  })
  writeFileSync(env.EVERYPLACE_T3, "#!/usr/bin/env node\nconsole.error(process.env.T3_ACP_MCP_AUTHORIZATION); process.exit(1)\n")
  const failed = run("handoff")
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /bridge failed/)
  assert.doesNotMatch(failed.stderr, /test-only/)
})

test("handoff fails when T3 does not confirm the same destination", t => {
  const { env, run } = setup(t)
  env.T3_ACP_MCP_ENDPOINT = "http://localhost.invalid"
  env.T3_ACP_MCP_AUTHORIZATION = "test-only"
  for (const response of [{ isError: true }, { structuredContent: { state: "proposed", environmentId: "other" } }, { structuredContent: { state: "completed", environmentId: "machine" } }]) {
    writeFileSync(env.EVERYPLACE_T3, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(response))})\n`, { mode: 0o700 })
    const { status, stderr } = run("handoff", "--environment", "machine")
    assert.equal(status, 1)
    assert.match(stderr, /did not confirm/)
  }
  assert.match(run("handoff", "--project", "repo").stderr, /Specify a machine/)
  assert.match(run("handoff", "--environment", " ").stderr, /non-empty/)
})

test("watch skips low usage, supersedes pending work and validates cached excerpts", { timeout: 10000 }, async t => {
  const { cwd, env } = setup(t)
  const child = spawn(process.execPath, [bin, "context", "--watch"], { cwd, env })
  t.after(() => child.kill())
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await output.next()).value)
  const line = (text, used = 70000) => JSON.stringify({
    provider: "local", model: "model", sessionId: "session", nativeId: "native",
    windowTokens: 100000, estimatedTokens: used, messages: [{ role: "user", text }],
  }) + "\n"
  child.stdin.write(line("first", 500))
  assert.equal((await next()).state, "idle")
  child.stdin.write(line("superseded") + line("latest"))
  const ready = await next()
  assert.equal(ready.state, "ready")
  assert.equal(ready.prepared.text, "user: latest")
  child.stdin.write(line("latest"))
  assert.deepEqual(await next(), { state: "reused", prepared: ready.prepared })
  child.stdin.write(line("latest", 500))
  assert.deepEqual(await next(), { state: "idle", prepared: null })
  child.stdin.write('{"private":invalid}\n')
  assert.deepEqual(await next(), { state: "error", message: "Invalid snapshot JSON." })
  child.stdin.end(line("updated"))
  const updated = await next()
  assert.equal(updated.state, "ready")
  assert.equal(updated.prepared.text, "user: updated")
  assert.equal((await output.next()).done, true)
})

test("watch reads a snapshot with U+2028 and U+2029 in a message as one line", { timeout: 10000 }, t => {
  const { cwd, env } = setup(t)
  const text = "before\u2028middle\u2029after"
  const { stdout } = spawnSync(process.execPath, [bin, "context", "--watch"], { cwd, env, encoding: "utf8", input: JSON.stringify({
    provider: "local", model: "model", sessionId: "session", nativeId: "native",
    windowTokens: 100000, estimatedTokens: 70000, messages: [{ role: "user", text }],
  }) + "\n" })
  const { state, prepared } = JSON.parse(stdout)
  assert.equal(state, "ready")
  assert.equal(prepared.text, "user: " + text)
})
