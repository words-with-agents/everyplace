// A service can accept a connection and then drop it, stop halfway or never answer. None of these may stop `sync --watch` or hang a command.
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { signIn } from "../cli/src/connection-oauth.mjs"
import { main, paths } from "../cli/src/main.mjs"
import { superviseOnce } from "../cli/src/recovery.mjs"
import { poolCapacity } from "../cli/src/recovery-signals.mjs"
import { setWebhooks } from "../cli/src/webhooks.mjs"
import { createT3, FAILURES } from "./fixtures/recovery-t3.mjs"

const silent = () => {}
const poolAnswers = {
  "drops the connection": (_req, res) => { res.write("[", () => res.destroy()) },
  "sends malformed JSON": (_req, res) => { res.end("[oops") },
}

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-unanswered-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function listen(t, answer, ...at) {
  const server = createServer(answer).listen(...at)
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, "listening")
  return server
}

/** Runs limits of 10 seconds or more `times` faster. */
function fastLimits(t, times) {
  const { timeout } = AbortSignal
  const { setTimeout } = globalThis
  t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms / times))
  t.mock.method(globalThis, "setTimeout", (run, ms, ...args) => setTimeout(run, ms >= 10_000 ? ms / times : ms, ...args))
}

/** A paired computer whose watcher syncs every 20 ms. It is removed from its profile, which ends the watcher, once `enough(syncs)`. */
async function watcher(t, { reply = {}, routes = {}, enough }) {
  const home = folder(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), HOME: home, PATH: "" }
  const where = paths(env)
  let syncs = 0
  const server = await listen(t, (req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk }).on("end", () => {
      if (routes[req.url]) return routes[req.url](req, res)
      const stop = req.url === "/api/device/sync" && enough(syncs++)
      const answer = stop ? { message: "This computer was removed." } : { revision: 1, ...(JSON.parse(body).since !== 1 && { items: [] }), ...reply }
      res.writeHead(stop ? 401 : 200, { "content-type": "application/json" }).end(JSON.stringify(answer))
    })
  }, 0, "127.0.0.1")
  const config = { server: `http://127.0.0.1:${server.address().port}`, token: "m".repeat(40), workspaceId: "ws_test", workspaceName: "Test", machineId: "mc_test" }
  mkdirSync(where.data)
  writeFileSync(where.config, JSON.stringify(config))
  const lines = []
  const watch = (...args) => main(["sync", "--watch", "--interval", "0.02", ...args], { env, minIntervalMs: 20, log: line => lines.push(line) })
  return { home, env, where, config, lines, watch }
}

test("Teleproxy's answer gives the pool's capacity", async t => {
  const dir = folder(t)
  await listen(t, (_req, res) => { res.end(JSON.stringify([{ provider: "codex", state: "ready" }])) }, join(dir, "control.sock"))
  assert.equal((await poolCapacity(dir, "codex")).available, true)
})

test("an account label stays whole when Teleproxy's answer splits one of its characters", async t => {
  const dir = folder(t)
  const accounts = [{ provider: "codex", label: "Málaga", state: "ready" }]
  const answer = Buffer.from(JSON.stringify(accounts))
  const middle = answer.indexOf("á") + 1
  let parts = 0
  await listen(t, (_req, res) => { res.write(answer.subarray(0, middle)); setTimeout(() => res.end(answer.subarray(middle)), 20) }, join(dir, "control.sock"))
  const on = IncomingMessage.prototype.on
  t.mock.method(IncomingMessage.prototype, "on", function (event, run) {
    return on.call(this, event, event === "data" && this.statusCode ? chunk => { parts++; run(chunk) } : run)
  })
  // The capacity has no labels in it, so look at the answer where it is parsed.
  const parse = t.mock.method(JSON, "parse")
  assert.equal((await poolCapacity(dir, "codex")).available, true)
  assert.ok(parts > 1, "the answer arrived in parts")
  assert.deepEqual(parse.mock.calls.map(call => call.result), [accounts])
})

for (const [name, answer] of Object.entries(poolAnswers)) {
  test(`a Teleproxy that ${name} counts as no pool`, { timeout: 20_000 }, async t => {
    const dir = folder(t)
    await listen(t, answer, join(dir, "control.sock"))
    assert.equal(await poolCapacity(dir, "codex"), undefined)
  })

  test(`sync --watch keeps syncing when Teleproxy ${name}`, { timeout: 30_000 }, async t => {
    let asked = 0
    const { home, env, where, watch } = await watcher(t, { reply: { shareSessions: false }, enough: syncs => asked && syncs >= 4 })
    const t3 = createT3(home)
    t.after(() => t3.db.close())
    const now = Date.now()
    t3.dead("q", now - 60_000, FAILURES.quota)
    const show = async threadId => ({ threadId, latestRunId: `run:${threadId}:1`, status: "failed", activeRunId: null, parentThreadId: null, snoozedUntil: null, pendingRequestCount: 0, archived: false, settled: false, snoozed: false })
    await superviseOnce({ dir: where.data, t3dir: t3.t3dir, now, show, capacity: async () => undefined, sendTo: () => assert.fail() })
    await listen(t, (req, res) => { asked++; answer(req, res) }, join(home, "control.sock"))
    Object.assign(env, { T3CODE_HOME: t3.t3dir, EVERYPLACE_T3: "/bin/false", TELEPROXY_POOL_DIR: home })
    assert.equal(await watch(), 1)
    assert.ok(asked)
  })
}

test("sync --watch gives up on a webhook claim and a Tailscale list that Everyplace never answers", { timeout: 30_000 }, async t => {
  fastLimits(t, 100)
  const asked = { hooks: 0, tailscale: 0 }
  const { where, config, lines, watch } = await watcher(t, {
    reply: { shareSessions: false, hooks: true, discoveryId: "ts_abc" },
    routes: {
      "/api/device/hooks": (_req, res) => { if (++asked.hooks === 2) res.write("{") },
      "/api/device/tailscale": (_req, res) => { if (++asked.tailscale === 2) res.write("{") },
    },
    enough: syncs => syncs >= 3, // the first pass syncs twice
  })
  setWebhooks(where, config, true)
  assert.equal(await watch("--tailscale"), 1)
  assert.deepEqual(asked, { hooks: 2, tailscale: 2 })
  assert.ok(lines.includes("Couldn't pick up webhook deliveries. Trying again on the next poll."))
  assert.ok(lines.includes("Couldn't update the Tailscale list. Library sync will continue."))
})

test("sync --watch keeps syncing while the session link is stuck starting, and waits for it before it ends", { timeout: 30_000 }, async t => {
  fastLimits(t, 20)
  let asked = 0
  let gaveUp
  const failed = line => /^Session link is off for now: .*did not answer in 40 seconds/.test(line)
  const { where, lines, watch } = await watcher(t, { enough: (syncs) => {
    if (!asked || syncs < 4) return false
    gaveUp = lines.some(failed)
    return true
  } })
  mkdirSync(join(where.data, "link"))
  await listen(t, () => { asked++ }, join(where.data, "link", "control.sock"))
  assert.equal(await watch(), 1)
  assert.equal(asked, 1)
  assert.equal(gaveUp, false, "the syncs passed before the start gave up")
  assert.ok(failed(lines.at(-2)))
  assert.match(lines.at(-1), /removed/)
})

const resource = "/.well-known/oauth-protected-resource"
const server = "/.well-known/oauth-authorization-server"
for (const [name, stuck, half] of [
  ["its resource address", `${resource}/mcp`],
  ["its fallback resource address", resource],
  ["its authorization server address", server],
  ["the client registration", "/register"],
  ["half of its resource description", `${resource}/mcp`, true],
]) {
  test(`a sign-in names the service that does not answer ${name}`, { timeout: 20_000 }, async t => {
    fastLimits(t, 100)
    let origin
    const service = await listen(t, (req, res) => {
      if (req.url === stuck) return half ? res.write("{") : silent()
      if (req.url === `${resource}/mcp`) return res.writeHead(404).end()
      res.end(JSON.stringify(req.url === server ? { registration_endpoint: `${origin}/register` } : {}))
    }, 0, "127.0.0.1")
    origin = `http://127.0.0.1:${service.address().port}`
    await assert.rejects(signIn("notes", { url: `${origin}/mcp` }, {}, { home: folder(t), env: { PATH: "" }, input: new PassThrough(), output: new PassThrough() }),
      { message: `${new URL(origin).host} did not answer in 10 seconds, so the sign-in stopped. Check that the service is up, then run the command again.` })
  })
}
