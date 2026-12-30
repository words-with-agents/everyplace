import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createCodexMcpSession } from "../src/connections.mjs"

function fixture(t, store = "file") {
  const home = mkdtempSync(join(tmpdir(), "gateway-retry-"))
  writeFileSync(join(home, "config.toml"), `mcp_oauth_credentials_store = "${store}"\n`)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync("starts", ".")
let pending, page = 0
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "initialized") return
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method !== "mcpServerStatus/list") return send({})
  const name = params.serverName
  if (fs.existsSync("pages")) {
    fs.appendFileSync("attempts", ".")
    const nextCursor = JSON.parse(fs.readFileSync("pages", "utf8"))[page++]
    return send({ data: [{ name: name ?? "server" + page }], nextCursor })
  }
  const answer = () => send({ data: [{ name, authStatus: "unsupported", runtimeStatus: "connected" }] })
  if (name === "slow") {
    fs.appendFileSync("attempts", ".")
    if (fs.existsSync("recovered")) return answer()
    if (fs.existsSync("delay")) {
      const timer = setInterval(() => {
        if (fs.existsSync("delay")) return
        clearInterval(timer)
        answer()
      }, 10)
    }
    pending = answer
    return
  }
  if (name === "release") pending()
  answer()
})
`, { mode: 0o700 })
  const session = createCodexMcpSession({ PATH: home, CODEX_HOME: home }, home, { connectionWaitMs: 1000 })
  t.after(async () => {
    await session.close()
    rmSync(home, { recursive: true, force: true })
  })
  const status = rows => rows.find(row => row.name === "slow")?.runtimeStatus
  const search = () => session.use(status, { search: true, broad: true, waitForSet: new Set(["fast", "slow"]), hasMatch: () => false })
  return { home, session, search, attempts: () => readFileSync(join(home, "attempts"), "utf8") }
}

test("repeated misses share a background retry until sign-in changes", async t => {
  const { home, search, attempts } = fixture(t)
  assert.equal(await search(), "unanswered")
  assert.equal(await search(), "unanswered")
  assert.equal(await search(), "unanswered")
  writeFileSync(join(home, "auth.json"), "{}")
  assert.equal(await search(), "unanswered")
  assert.equal(attempts(), "...")
})

test("a reply after the retrying search returns restores the connection", async t => {
  const { session, search, attempts } = fixture(t)
  assert.equal(await search(), "unanswered")
  assert.equal(await search(), "unanswered")
  await session.use(() => {}, { waitFor: "release" })
  assert.equal(await search(), "connected")
  assert.equal(attempts(), "..")
})

test("a connection that answers promptly on retry appears in the next search", async t => {
  const { home, search } = fixture(t)
  assert.equal(await search(), "unanswered")
  writeFileSync(join(home, "recovered"), "")
  assert.equal(await search(), "connected")
})

test("auto storage lets a delayed retry finish across broad searches", async t => {
  const { home, search, attempts } = fixture(t, "auto")
  assert.equal(await search(), "unanswered")
  writeFileSync(join(home, "delay"), "")
  assert.equal(await search(), "unanswered")
  assert.equal(await search(), "unanswered")
  rmSync(join(home, "delay"))
  assert.equal(await search(), "connected")
  assert.equal(attempts(), "..")
})

test("a background timeout retires an entirely unresponsive child", async t => {
  const { session, home } = fixture(t)
  const search = () => session.use(rows => rows[0].runtimeStatus, { search: true, broad: true, waitFor: "slow" })
  assert.equal(await search(), "unanswered")
  assert.equal(await search(), "unanswered")
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(await search(), "unanswered")
  assert.equal(readFileSync(join(home, "starts"), "utf8"), "...")
})

for (const [cursors, expected] of [[["a", "a"], 2], [["a", "b", "a"], 3], [[123], 1], [[0], 1]]) {
  test(`server status rejects broken pagination ${JSON.stringify(cursors)} before returning partial tools`, async t => {
    const { home, session, attempts } = fixture(t)
    writeFileSync(join(home, "pages"), JSON.stringify(cursors))
    await assert.rejects(session.use(rows => rows, { waitFor: "fast" }), { code: "CODEX_RPC" })
    assert.equal(attempts().length, expected)
  })
}

test("server status follows a valid cursor to the last page", async t => {
  const { home, session, attempts } = fixture(t)
  writeFileSync(join(home, "pages"), JSON.stringify(["a", null]))
  assert.deepEqual(await session.use(rows => rows.map(row => row.name), {}), ["server1", "server2"])
  assert.equal(attempts(), "..")
})
