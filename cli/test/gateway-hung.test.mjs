import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createCodexMcpSession } from "../src/connections.mjs"

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "gateway-retry-"))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
let pending
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "initialized") return
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method !== "mcpServerStatus/list") return send({})
  const name = params.serverName
  const answer = () => send({ data: [{ name, runtimeStatus: "connected" }] })
  if (name === "slow") {
    fs.appendFileSync("attempts", ".")
    if (fs.existsSync("recovered")) return answer()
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
  const search = () => session.use(status, { search: true, waitForSet: new Set(["fast", "slow"]), hasMatch: () => false })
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
