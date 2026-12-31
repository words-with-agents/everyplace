import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { link, linkHost } from "../cli/src/link.mjs"

const siteOrigin = "https://everyplace.test"
const STUCK = /link serve did not answer in 40 seconds/

/** A `link serve` that answers its control socket with `reply`, on a clock that runs 40 times faster. */
async function serving(t, reply) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-control-"))
  mkdirSync(join(root, "link"))
  const socket = join(root, "link", "control.sock")
  const server = createServer(reply)
  await new Promise(resolve => server.listen(socket, resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { timeout } = AbortSignal
  t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms / 40))
  const lines = []
  const where = { data: root, home: root, config: join(root, "config.json"), sessionPolicyKnown: true }
  return { socket, lines, options: { where, env: {}, siteOrigin, log: line => lines.push(line) } }
}

for (const [name, reply] of [
  ["never answers", () => {}],
  ["stops in the middle of an answer", (req, res) => { res.write("{") }],
]) {
  test(`a link serve that ${name} ends the command and leaves sync --watch running`, { timeout: 20_000 }, async t => {
    const { socket, lines, options } = await serving(t, reply)
    await Promise.all([
      assert.rejects(link(["list"], options), STUCK),
      assert.rejects(link(["tunnel", "release"], options), STUCK),
      linkHost(options).tick(),
    ])
    assert.equal(lines.length, 1)
    assert.match(lines[0], STUCK)
    assert.ok(existsSync(socket), "the running serve keeps its socket")
  })
}

test("a link serve that a slow command holds for 30 seconds still answers", async t => {
  const { lines, options } = await serving(t, (req, res) => {
    setTimeout(() => res.end(JSON.stringify({ grants: [], sessions: [] })), 30_000 / 40)
  })
  assert.equal(await link(["list"], options), 0)
  assert.deepEqual(lines, ["No paired devices."])
})
