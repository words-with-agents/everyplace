import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { listActions, recordAction, updateAction } from "../cli/src/actions.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const pairing = { workspaceId: "ws_demo", machineId: "mc_a", token: "fake", server: "https://example.test" }

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-actions-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home, PATH: home }
  const pair = (token = pairing.token) => writeFileSync(join(home, "config.json"), JSON.stringify({ ...pairing, token }))
  pair()
  const lines: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => lines.push(line) })
  const uploads: any[] = []
  let epoch = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/device/sync") return Response.json({ revision: 1 })
    assert.equal(url.pathname, "/api/device/actions")
    assert.equal(init.redirect, "error")
    const body = JSON.parse(String(init.body))
    if (body.epoch === true) return Response.json({ epoch })
    uploads.push(body)
    if (body.clear) epoch++
    else assert.equal(body.epoch, epoch)
    return Response.json({ ok: true })
  })
  const rpc = async (...requests: object[]) => {
    const input = Readable.from(requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(["mcp", "--actions"], { env, input, output })
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  return { home, run, pair, lines, uploads, rpc }
}

const base = { kind: "revive", actor: "recovery", subjectKind: "thread", outcome: "pending" }

test("sharing actions sends hashed subjects, never detail, and sends a result change once", async (t) => {
  const { home, run, uploads } = setup(t)
  recordAction(home, { ...base, id: uuid(1), subject: "private-thread", cause: "quota", detail: { title: "private title", error: "/private/path", project: "app" } })
  assert.equal(await run("sync", "--share-actions"), 0)
  assert.equal(uploads.length, 1)
  const [sent] = uploads[0].actions
  assert.deepEqual(Object.keys(sent).sort(), ["actor", "at", "cause", "id", "kind", "outcome", "project", "subject", "subjectKind"])
  assert.match(sent.subject, /^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify(uploads), /private/)
  await run("sync")
  assert.equal(uploads.length, 1)
  updateAction(home, uuid(1), { outcome: "ok" })
  await run("sync")
  assert.equal(uploads.length, 2)
  assert.equal(uploads[1].actions[0].outcome, "ok")
  assert.equal(uploads[1].actions[0].subject, sent.subject)
})

test("a different pairing hashes the same thread differently, and re-enabling sends the history again", async (t) => {
  const { home, run, pair, uploads } = setup(t)
  recordAction(home, { ...base, id: uuid(1), subject: "thread-1" })
  await run("sync", "--share-actions")
  const first = uploads[0].actions[0].subject
  await run("sync", "--no-share-actions")
  assert.deepEqual(uploads.at(-1), { clear: true })
  pair("another-token")
  await run("sync", "--share-actions")
  assert.equal(uploads.at(-1).actions.length, 1)
  assert.notEqual(uploads.at(-1).actions[0].subject, first)
})

test("actions are shared by default, nothing is sent after opting out, and a computer with no actions sends nothing", async (t) => {
  const { home, run, uploads, lines } = setup(t)
  await run("sync", "--no-share-actions")
  uploads.length = 0
  recordAction(home, { ...base, subject: "thread-1" })
  await run("sync")
  await run("status")
  assert.equal(uploads.length, 0)
  assert.ok(lines.includes("Action sharing: off"))
  const on = setup(t)
  recordAction(on.home, { ...base, subject: "thread-1" })
  await on.run("sync")
  assert.equal(on.uploads.length, 1)
  const empty = setup(t)
  await empty.run("sync", "--share-actions")
  assert.equal(empty.uploads.length, 0)
  await assert.rejects(run("ask", "--share-actions"), /configured with everyplace sync/)
})

test("the actions command shows local detail, filters and pages", async (t) => {
  const { home, run, lines } = setup(t)
  for (const n of [1, 2, 3]) recordAction(home, { ...base, id: uuid(n), at: n * 1000, subject: `t-${n}`, kind: n === 2 ? "park" : "revive", detail: { title: `Title ${n}` } })
  await run("actions", "--json", "--limit", "2")
  const page = JSON.parse(lines.at(-1)!)
  assert.deepEqual(page.actions.map((row: any) => row.id), [uuid(3), uuid(2)])
  assert.equal(page.actions[0].detail.title, "Title 3")
  await run("actions", "--json", "--before", page.nextCursor)
  assert.deepEqual(JSON.parse(lines.at(-1)!).actions.map((row: any) => row.id), [uuid(1)])
  await run("actions", "--json", "--kind", "park")
  assert.deepEqual(JSON.parse(lines.at(-1)!).actions.map((row: any) => row.id), [uuid(2)])
  await run("actions", "--subject", "t-3")
  assert.match(lines.at(-1)!, /revive {2}thread t-3 {2}pending {2}\{"title":"Title 3"\}/)
  await assert.rejects(run("actions", "--kind", "reboot"), /Choose a kind/)
  await assert.rejects(run("actions", "--limit", "0"), /limit/)
  await assert.rejects(run("actions", "--from", "2026-01-01"), /Run everyplace actions/)
})

test("the local MCP tool reads the same page and is offered only with --actions", async (t) => {
  const { home, rpc } = setup(t)
  recordAction(home, { ...base, id: uuid(1), subject: "t-1", detail: { title: "Private" } })
  const [list, call] = await rpc({ method: "tools/list" }, { method: "tools/call", params: { name: "get_my_actions", arguments: { subject: "t-1" } } })
  assert.ok(list.result.tools.some((tool: any) => tool.name === "get_my_actions"))
  const result = JSON.parse(call.result.content[0].text)
  assert.equal(result.actions[0].detail.title, "Private")
  assert.deepEqual(listActions(home, {}).map((row: any) => row.id), [uuid(1)])
  const plain = await (async () => {
    const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n"])
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(["mcp"], { env: { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }, input, output })
    return JSON.parse(text.trim()).result.tools.map((tool: any) => tool.name)
  })()
  assert.ok(!plain.includes("get_my_actions"))
})
