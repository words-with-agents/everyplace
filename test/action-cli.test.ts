import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { listActions, recordAction } from "../cli/src/actions.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const pairing = { workspaceId: "ws_demo", machineId: "mc_a", token: "fake", server: "https://example.test" }

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-actions-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home, PATH: home }
  writeFileSync(join(home, "config.json"), JSON.stringify(pairing))
  const lines: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => lines.push(line) })
  const rpc = async (...requests: object[]) => {
    const input = Readable.from(requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(["mcp", "--actions"], { env, input, output })
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  return { home, run, lines, rpc }
}

const base = { kind: "revive", actor: "recovery", subjectKind: "thread", outcome: "pending" }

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
