import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { recordAction } from "../cli/src/actions.mjs"
import { MAX_BYTES, MAX_ROWS, capResult, historyMethods } from "../cli/src/link-history.mjs"
import { startLink } from "../cli/src/link.mjs"
import { SITE, fixtures, freePort, pairDevice } from "./link-fixtures.mjs"

const code = async promise => promise.then(() => null, error => error.code)

test("history.describe names this computer and its readers; history.read runs one", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-history-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ machineId: "machine-1", workspaceId: "ws-1" }))
  for (const subject of ["a", "b"]) recordAction(where.data, { kind: "revive", actor: "recovery", subjectKind: "thread", subject, outcome: "ok" })
  const logger = { info() {}, warn() {} }
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: await freePort(), tailscale: false })
  t.after(() => served.close())

  const phone = await pairDevice(env, "phone")
  const conn = phone.open()
  t.after(() => conn.close())

  assert.deepEqual(await conn.request("history.describe", {}), { machineId: "machine-1", workspaceId: "ws-1", readers: ["actions", "teleproxy.history", "teleproxy.events"] })
  const read = await conn.request("history.read", { reader: "actions", limit: 1 })
  assert.equal(read.rows.length, 1)
  assert.ok(read.nextCursor)
  assert.equal(read.truncated, false)
  assert.equal(await code(conn.request("history.read", { reader: "nope" })), "host:unknown_reader")
  assert.equal(await code(conn.request("history.read", {})), "host:invalid_params")
  assert.equal(await code(conn.request("history.read", { reader: "actions", limit: 9999 })), "host:invalid_params")
})

test("the shared cap limits rows and bytes for every reader", () => {
  const many = capResult({ rows: Array.from({ length: MAX_ROWS + 5 }, (_, i) => i) })
  assert.equal(many.rows.length, MAX_ROWS)
  assert.equal(many.truncated, true)
  const fat = capResult({ rows: Array.from({ length: 100 }, () => "界".repeat(10_000)) })
  assert.ok(Buffer.byteLength(JSON.stringify(fat)) <= MAX_BYTES && fat.rows.length < 100 && fat.truncated)
  const page = capResult({ rows: ["a", "界".repeat(100_000)], nextCursor: null, cursorFor: row => row })
  assert.equal(page.nextCursor, "a")
  assert.throws(() => capResult({ rows: [], note: "x".repeat(MAX_BYTES) }), { code: "host:result_too_large" })
})

test("the byte cap accepts an exact fit and refuses an oversized first row with a cursor", () => {
  const bytes = MAX_BYTES - Buffer.byteLength(JSON.stringify({ rows: ["界"], truncated: false }))
  const row = "界" + "x".repeat(bytes)
  const cursorFor = () => "next"
  assert.deepEqual(capResult({ rows: [row], cursorFor }), { rows: [row], truncated: false })
  assert.throws(() => capResult({ rows: [row + "x"], cursorFor }), { code: "host:result_too_large" })
})

test("the history methods need scope read and take a registry", async () => {
  const table = historyMethods({ where: { config: "/none" }, registry: { echo: params => ({ rows: [params] }) } })
  assert.deepEqual(Object.values(table).map(method => method.scope), ["read", "read"])
  assert.deepEqual(table["history.describe"].run(), { machineId: null, workspaceId: null, readers: ["echo"] })
  assert.deepEqual(table["history.read"].run({ reader: "echo", a: 1 }), { rows: [{ a: 1 }], truncated: false })
  assert.throws(() => table["history.read"].run({ reader: "toString" }), { code: "host:unknown_reader" })
})
