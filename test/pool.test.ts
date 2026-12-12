import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

function pool(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "loadout-pool-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keyFile = join(home, "key")
  writeFileSync(keyFile, "local-secret\n", { mode: 0o600 })
  const env = { LOADOUT_HOME: home, LOADOUT_POOL_KEY_FILE: keyFile }
  const lines: string[] = []
  const output = { isTTY: true, write: (line: string) => lines.push(line) }
  const run = (provider: string) => main(["pool", "login", provider], { env, output })
  return { home, env, run, output, lines }
}

test("Pool stays hidden by default and only starts sign-in in a terminal", async (t) => {
  const { run, output, env, lines } = pool(t)
  const log = (line: string) => lines.push(line)
  const request = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"))
  await main(["--help"], { env: {}, log })
  assert.equal(await main(["pool", "login", "claude"], { env: {}, log }), 1)
  assert.doesNotMatch(lines.join(""), /pool/i)
  await main(["--help"], { env, log })
  assert.match(lines.join(""), /pool login/)
  await assert.rejects(run("other"), /claude\|codex/)
  output.isTTY = false
  await assert.rejects(run("codex"), /terminal/)
  assert.equal(request.mock.callCount(), 0)
})

test("each login uses a fresh browser session and leaves the accounts with the local service", async (t) => {
  const { run, home, lines } = pool(t)
  const base = "http://127.0.0.1:8317/v0/management/"
  const requests: string[] = []
  const replies: unknown[] = []
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer local-secret")
    assert.equal(init.redirect, "error")
    requests.push(url)
    return Response.json(replies.shift())
  })
  for (const [index, provider] of ["claude", "codex", "codex"].entries()) {
    const host = provider === "claude" ? "claude.ai" : "auth.openai.com"
    const state = "login-" + index
    const url = `https://${host}/oauth/authorize?state=${state}`
    replies.push({ state, url })
    if (index === 0) replies.push({ status: "wait" })
    replies.push({ status: "ok", auth_id: "private-account" })
    assert.equal(await run(provider), 0)
    assert.deepEqual(requests.splice(0), [
      base + (provider === "claude" ? "anthropic" : "codex") + "-auth-url?is_webui=true",
      ...Array(index === 0 ? 2 : 1).fill(base + "get-auth-status?state=" + state),
    ])
    assert.ok(lines.at(-2)!.includes(url))
  }
  assert.doesNotMatch(lines.join(""), /local-secret|private-account/)
  assert.deepEqual(readdirSync(home), ["key"])
})

test("rejects a mismatched link and never relays service errors or account data", async (t) => {
  const { run, lines } = pool(t)
  const url = "https://claude.ai/oauth/authorize?state=good"
  const replies = [
    { state: "bad", url },
    { state: "good", url: url.replace("claude.ai", "example.org") },
    { state: "good", url },
    { status: "error", error: "private-account" },
  ]
  t.mock.method(globalThis, "fetch", () => Response.json(replies.shift()))
  await assert.rejects(run("claude"), /invalid sign-in link/)
  await assert.rejects(run("claude"), /invalid sign-in link/)
  assert.deepEqual(lines, [])
  await assert.rejects(run("claude"), { message: "Sign-in failed. Start a new Pool login." })
  assert.doesNotMatch(lines.join(""), /private-account|Signed in/)
})
