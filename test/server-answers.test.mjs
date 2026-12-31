import assert from "node:assert/strict"
import { once } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, test } from "node:test"
import { retryBundles } from "../cli/src/bundle-transfer.mjs"
import { pairingKey, workflowFolder } from "../cli/src/files.mjs"
import { ApiError, main, paths } from "../cli/src/main.mjs"
import { toolFailure } from "../cli/src/usage/failure.mjs"

// What a hotel or airport network answers for every address until the person signs in.
const signInPage = { status: 200, type: "text/html", body: "<!doctype html><title>Sign in to this network</title>" }
const empty = { status: 204, type: "text/plain" }
const json = (status, body) => ({ status, type: "application/json", body: JSON.stringify(body) })
const removed = json(401, { message: "This computer was removed. Pair it again." })
const synced = json(200, { revision: 1, items: [] })

async function serve(t, answers) {
  const server = createServer((req, res) => {
    const answer = answers[req.url.split("?")[0]] ?? answers["*"]
    const { status, type, body } = typeof answer === "function" ? answer() : answer
    req.resume()
    res.writeHead(status, { "content-type": type }).end(body)
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}`
}

function paired(t, server) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-answers-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), HOME: home, PATH: "" }
  const where = paths(env)
  const config = { server, token: "m".repeat(40), workspaceId: "ws_test", workspaceName: "Test", machineId: "mc_test" }
  mkdirSync(where.data)
  writeFileSync(where.config, JSON.stringify(config))
  const run = async (args, options) => {
    const lines = []
    try {
      const code = await main(args, { env, log: line => lines.push(line), minIntervalMs: 20, ...options })
      return { code, text: lines.join("\n") }
    } catch (error) {
      return { code: 1, text: [...lines, error.message].join("\n") }
    }
  }
  return { home, env, where, config, run }
}

describe("answers from Everyplace", { concurrency: 4 }, () => {
for (const [name, answer] of [["a network's sign-in page", signInPage], ["an empty answer", empty]]) test(`${name} never counts as a saved change`, async t => {
  const server = await serve(t, { "*": answer })
  const { where, config, run, env } = paired(t, server)
  const skills = { env: { ...env, EVERYPLACE_SKILLS_TOKEN: "t" } }
  for (const [args, options] of [
    [["unpair"]], [["link", "on"]], [["accounts", "use", "claude", "auto"]], [["sync"]], [["sync", "--skills-only"]],
    [["skills", "decline", "inv_abc", "--server", server, "--profile", "ws_test", "--yes"], skills],
  ]) {
    const { code, text } = await run(args, options)
    assert.equal(code, 1, args.join(" "))
    assert.match(text, /in a format this CLI does not read/, args.join(" "))
  }
  assert.ok(existsSync(where.config))
  assert.ok(!existsSync(join(where.data, "link", `sessions-${pairingKey(config)}`)))
})

for (const [name, answer] of [["a sign-in page", signInPage], ["an empty answer", empty]]) test(`${name} in place of the approval leaves the computer unpaired`, async t => {
  let server
  server = await serve(t, {
    "/api/auth/device/code": () => json(200, { device_code: "d", user_code: "ABCDEFGH", verification_uri_complete: `${server}/device?user_code=ABCDEFGH`, expires_in: 60, interval: 0 }),
    "*": answer,
  })
  const { where, run } = paired(t, server)
  rmSync(where.config)
  assert.match((await run(["pair", "--server", server])).text, /in a format this CLI does not read/)
  assert.ok(!existsSync(where.config))
})

test("the watcher says it could not reach Everyplace only when it got no answer", async t => {
  const watch = async (answer, prepare) => {
    let polls = 0
    const computer = paired(t, await serve(t, { "/api/device/sync": () => polls++ ? removed : answer, "*": json(200, {}) }))
    prepare?.(computer)
    return (await computer.run(["sync", "--watch", "--interval", "0.02"])).text
  }
  assert.match(await watch(json(500, { message: "Server error" })), /^Sync failed, retrying \(Server error\)$/m)
  assert.match(await watch(signInPage), /^Sync failed, retrying \(Everyplace answered in a format/m)
  assert.match(await watch({ status: 200, type: "application/json", body: '{"revision":' }), /^Sync failed, retrying/m)
  if (process.getuid?.() === 0) return
  const locked = await watch(json(200, { revision: 1, items: [{ id: "a", kind: "skill", name: "a", body: "a", source: "", version: 1, updatedAt: 0 }] }), ({ where }) => {
    mkdirSync(where.store, { recursive: true })
    chmodSync(where.store, 0o500)
  })
  assert.match(locked, /^Sync failed, retrying \(EACCES/m)
})

test("status names why the session link is unknown", async t => {
  const status = async server => (await paired(t, server).run(["status"])).text
  assert.match(await status(await serve(t, { "*": json(500, {}) })), /^Session link: unknown\. .*Everyplace answered HTTP 500/m)
  assert.match(await status(await serve(t, { "*": signInPage })), /^Session link: unknown\. .*in a format this CLI does not read/m)
  assert.match(await status("http://127.0.0.1:9"), /^Session link: unknown\. .*could not reach Everyplace/m)
})

test("a refused upload names the server's answer, and a damaged database names the database", async t => {
  const sync = async (reply, prepare) => {
    const computer = paired(t, await serve(t, { "/api/device/sync": synced, "*": reply }))
    const sessions = join(computer.home, ".claude/projects/p")
    mkdirSync(sessions, { recursive: true })
    writeFileSync(join(sessions, "session.jsonl"), JSON.stringify({ type: "assistant", sessionId: "s", timestamp: Date.now() - 1000, message: { content: [{ type: "tool_use", id: "x", name: "mcp__github__search", input: {} }] } }) + "\n")
    prepare?.(computer)
    return (await computer.run(["sync", "--share-usage"])).text
  }
  const damage = (folder, file) => {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, file), "not a database ".repeat(100))
  }
  assert.match(await sync(json(403, { message: "This computer syncs skills only." })), /^Sharing usage was refused by Everyplace \(HTTP 403\)/m)
  assert.match(await sync(json(200, { stored: true }), ({ where }) => damage(join(where.data, "usage"), "usage.db")), /^Sharing usage failed: the local database could not be read/m)
  assert.match(await sync(json(200, { stored: true }), ({ where, config }) => damage(workflowFolder(where, config), "workflows.db")), /^Sharing limitation counts failed: the local database could not be read/m)
})

test("only a refusal or another computer's answer asks for the selected primary", async t => {
  const share = async answer => (await paired(t, await serve(t, { "*": answer })).run(["teleproxy", "share"])).text
  for (const status of [429, 500]) assert.match(await share(json(status, {})), new RegExp(`^Checking the primary server failed: Everyplace answered HTTP ${status}`))
  assert.match(await share(signInPage), /^Everyplace answered in a format this CLI does not read/)
  for (const answer of [json(403, {}), json(200, { machineId: "mc_other" })]) assert.match(await share(answer), /^Check the selected primary server/)
})

test("agents choosing a computer hear about the pairing only when the pairing was refused", async t => {
  const list = async status => {
    const { home, where, config, run } = paired(t, await serve(t, { "*": json(status, {}) }))
    writeFileSync(join(where.data, "cua-enabled"), pairingKey(config))
    const input = new PassThrough()
    const output = new PassThrough({ encoding: "utf8" })
    const done = run(["gateway", "--codex-home", home], { input, output })
    input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_computers", arguments: {} } }) + "\n")
    await done
    return JSON.parse(output.read()).result.content[0].text
  }
  for (const status of [429, 500]) assert.match(await list(status), new RegExp(`^Reading computer preferences failed: Everyplace answered HTTP ${status}`))
  assert.match(await list(403), /Check the pairing/)
})

test("a restore blames its request only when that is the cause", async t => {
  const { where, config } = paired(t, "http://127.0.0.1:9")
  const pending = join(where.data, "private/bundle-requests")
  mkdirSync(pending, { recursive: true })
  writeFileSync(join(pending, "tool"), JSON.stringify({ name: "tool", host: "desk", source: "mc_source", revision: "a".repeat(64), target: "mc_test" }))
  const restore = async post => {
    const lines = []
    await retryBundles(where, config, { log: line => lines.push(line), post }, new AbortController().signal)
    return lines
  }
  assert.deepEqual(await restore(() => fetch(config.server)), ["Could not verify or install tool. Restoring it failed: could not reach Everyplace. Check the network and the server address in everyplace status, then retry."])
  assert.deepEqual(await restore(async () => { throw new ApiError(404, "No computer with that id.") }), ["Could not verify or install tool. Check the restore request."])
  writeFileSync(join(pending, "tool"), "{")
  assert.deepEqual(await restore(async () => ({})), ["Could not verify or install tool. Check the restore request."])
})

test("a tool that cannot reach Everyplace says so", async () => {
  const error = await fetch("http://127.0.0.1:9").catch(error => error)
  assert.match(toolFailure("get_claude_fallback", error), /^get_claude_fallback failed: could not reach Everyplace\. Check the network/)
  assert.match(toolFailure("get_claude_fallback", new DOMException("late", "TimeoutError")), /could not reach Everyplace/)
})
})

test("unrelated JSON never confirms a change or an account's link status", async t => {
  let answer
  t.mock.method(globalThis, "fetch", async () => Response.json(answer))
  for (const body of [null, {}, { ok: false, enabled: false, accountSelection: { claude: "old" } }]) {
    answer = body
    const { run, where, env } = paired(t, "https://example.test")
    const decline = await run(["skills", "decline", "inv_abc", "--server", "https://example.test", "--profile", "ws_test", "--yes", "--json"], { env: { ...env, EVERYPLACE_SKILLS_TOKEN: "t" } })
    assert.match(decline.text, /in a format this CLI does not read/)
    assert.match((await run(["teleproxy", "share"])).text, /in a format this CLI does not read/)
    for (const args of [["link", "on"], ["accounts", "use", "claude", "auto"], ["unpair"]]) {
      const result = await run(args)
      assert.equal(result.code, 1, args.join(" "))
      assert.match(result.text, /in a format this CLI does not read/)
    }
    assert.ok(existsSync(where.config))
    if (body?.enabled === undefined) assert.match((await run(["status"])).text, /Session link: unknown/)
  }
})

test("an approval without a token leaves the computer unpaired", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}))
  const { run, where } = paired(t, "https://example.test")
  rmSync(where.config)
  const input = new PassThrough()
  input.end("device-code\n")
  assert.match((await run(["pair", "--device-code-stdin"], { input })).text, /in a format this CLI does not read/)
  assert.ok(!existsSync(where.config))
})

test("neither sync reply can lift an opt-out without a valid revision and its changes", async t => {
  let replies
  t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift() ?? {}))
  const malformed = { kind: "instruction", name: "rules.md", body: "rules", disabledAgents: {} }
  const attachment = { kind: "skill", name: "tool", body: "rules", files: { "scripts/run.sh": 123 } }
  const source = { kind: "skill", name: "tool", body: "rules", source: {} }
  for (const invalid of [{ revision: 2, items: [source] }, { revision: 2, items: [attachment] }, { revision: 2, items: [malformed] }, {}, { revision: 2 }, { revision: 2, items: [null] }, { revision: 2, items: [{ id: "x", held: true }] }]) for (const first of [false, true]) {
    const { run, where, config } = paired(t, "https://example.test")
    const { saveSessionPolicy, linkEnabled } = await import("../cli/src/link-policy.mjs")
    saveSessionPolicy(where, config, { shareSessions: false })
    replies = first ? [invalid] : [{ revision: 1, items: [], shareSessions: false }, invalid]
    const result = await run(["sync"])
    assert.equal(linkEnabled(where), false)
    assert.match(result.text, /in a format this CLI does not read/)
  }
})

test("skills-only sync and pairing require boolean confirmation", async t => {
  const { run, where, config } = paired(t, "https://example.test")
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...config, skillsOnly: "false" }))
  assert.match((await run(["sync", "--skills-only"])).text, /did not confirm skills-only sync/)
  rmSync(where.config)
  const input = new PassThrough()
  input.end("device-code\n")
  assert.match((await run(["pair", "--skills-only", "--device-code-stdin"], { input })).text, /did not confirm skills-only pairing/)
  const browser = new PassThrough()
  browser.end("device-code\n")
  assert.match((await run(["pair", "--device-code-stdin"], { input: browser })).text, /in a format this CLI does not read/)
  assert.equal(fetch.mock.callCount(), 3)
  assert.ok(!existsSync(where.config))
})

test("skills-only sync rejects a full profile even after confirmation", async t => {
  let reply
  t.mock.method(globalThis, "fetch", async url => Response.json(String(url).endsWith("/skills-only") ? { skillsOnly: true } : reply))
  const restricted = { skillsOnly: true, items: [] }
  for (const scope of [{}, { skillsOnly: true }, { ...restricted, modelRules: { codex: true } }, { ...restricted, accountSelection: {} }, { ...restricted, claudeFallback: {} }]) {
    const { run, where, config } = paired(t, "https://example.test")
    const { saveSessionPolicy, linkEnabled } = await import("../cli/src/link-policy.mjs")
    saveSessionPolicy(where, config, { shareSessions: false })
    reply = { revision: 1, items: [{ kind: "script", name: "tool", body: "echo test" }], ...scope }
    const result = await run(["sync", "--skills-only"])
    assert.equal(linkEnabled(where), false)
    assert.match(result.text, /in a format this CLI does not read/)
  }
})

test("skills-only approval in the browser constrains the first sync", async t => {
  const { run, where, config } = paired(t, "https://example.test")
  rmSync(where.config)
  const input = new PassThrough()
  input.end("device-code\n")
  t.mock.method(globalThis, "fetch", async url => Response.json(String(url).endsWith("/pair")
    ? { ...config, skillsOnly: true }
    : { revision: 1, items: [] }))
  assert.match((await run(["pair", "--device-code-stdin"], { input })).text, /in a format this CLI does not read/)
})
