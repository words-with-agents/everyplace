import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { antigravitySource, readAntigravityHead } from "../cli/src/antigravity-sessions.mjs"
// @ts-expect-error plain JavaScript package
import { registrationKeys } from "../cli/src/connection-state.mjs"
// @ts-expect-error plain JavaScript package
import { capResult, MAX_BYTES } from "../cli/src/link-history.mjs"
// @ts-expect-error plain JavaScript helper
import { sandbox } from "./connection-setup-helper.mjs"
// @ts-expect-error plain JavaScript helper
import { antigravityStep } from "./link-fixtures.mjs"

test("Antigravity reads only message payloads and stops at any unfinished step", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-ag-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "conversations"))
  const path = join(root, "conversations", "mixed.db")
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  // The view raises an integer overflow if SQLite evaluates the unfinished step's payload.
  db.exec(`CREATE TABLE raw (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, payload BLOB);
    CREATE VIEW steps AS SELECT idx, step_type, status,
      CASE WHEN idx = 8 THEN abs(-9223372036854775808) ELSE payload END AS step_payload FROM raw;
    INSERT INTO raw VALUES (1, 77, 3, zeroblob(8 * 1024 * 1024))`)
  const insert = db.prepare("INSERT INTO raw (step_type, status, payload) VALUES (?, 3, ?)")
  insert.run(...antigravityStep(0, { prompt: "Hello" }))
  insert.run(14, null)
  insert.run(...antigravityStep(1, { reply: "Checking", calls: [["c1", "run_command", "{}"]] }))
  insert.run(...antigravityStep(2, { result: ["c1", "done"] }))
  // A system message with a timestamp and field 114 containing "hi".
  insert.run(101, Buffer.from([42, 4, 10, 2, 8, 1, 146, 7, 4, 10, 2, 104, 105]))
  insert.run(null, null)
  insert.run(77, null)
  insert.run(...antigravityStep(3, { prompt: "Later" }))
  const source = antigravitySource(root)
  const marker = db.prepare("UPDATE raw SET step_type = ?, status = ? WHERE idx = 8")
  for (const type of [77, 14, null]) {
    for (const status of [1, 2, 8, 9, 11]) {
      marker.run(type, status)
      const head = readAntigravityHead(path)
      assert.deepEqual(head.map((m: { blocks: { text: string }[] }) => m.blocks[0]!.text), ["Hello", "Checking", "done", "hi"])
      assert.deepEqual(readAntigravityHead(path, { limit: 2 }), head.slice(0, 2))
      assert.deepEqual(await Array.fromAsync(source.read({ sessionId: "mixed" })), head)
    }
  }
  marker.run(77, 3)
  assert.equal(readAntigravityHead(path).length, 5)
  assert.equal((await Array.fromAsync(source.read({ sessionId: "mixed" }))).length, 5)
})

test("registration checks scan saved names once, only when a free key needs checking", () => {
  let scans = 0
  const names = {
    *[Symbol.iterator]() {
      scans++
      yield* ["Taken", "Team A", "team.a", "Team B"]
    },
  }
  const addKey = registrationKeys(names, new Set(["taken"]))
  assert.equal(addKey("Taken"), "")
  assert.equal(scans, 0)
  assert.equal(addKey("Team A"), "")
  assert.equal(addKey("team.a"), "")
  assert.equal(addKey("Team B"), "team_b")
  assert.equal(scans, 1)
})

test("gateway search and connections check offer the same unambiguous registration commands", async t => {
  const box = sandbox(t)
  const names = Array.from({ length: 255 }, (_, i) => `Service ${i}`)
  names.push("service.1", "Service 2", "Taken", "bad;name", "-flag", "界", "x".repeat(65), "New.Entry")
  box.connections(names.map((name, i) => ({ name, url: `https://host${i}.example.org/mcp` })))
  box.register("taken", "https://another.example.org/mcp")
  const expected = ["new_entry", "service_0", ...Array.from({ length: 252 }, (_, i) => `service_${i + 3}`)]
    .map(key => `everyplace connections add ${key}`).sort()
  const check = await box.cli(["connections", "check", "--json"])
  assert.equal(check.code, 2, check.stderr)
  const rows = JSON.parse(check.stdout).connections
  assert.deepEqual(rows.filter((row: { origin: string }) => row.origin === "workspace")
    .map((row: { next?: string }) => row.next).filter(Boolean).sort(), expected)
  const gateway = box.gateway(["--grants-from", box.grantsFile])
  const entries = await gateway.search({})
  assert.deepEqual(entries.map((entry: { setup: { command: string } }) => entry.setup.command).sort(), expected)
  box.connections([{ name: "Service 1", url: "https://host1.example.org/mcp" }])
  assert.deepEqual((await gateway.search({})).map((entry: { path: string }) => entry.path), ["service_1"])
  await gateway.close()
})

test("history halves from the row limit and resumes at the last retained row", () => {
  const cursorFor = (row: { id: number }) => ({ after: row.id })
  for (const [count, size, kept] of [[201, 100, 200], [201, 65536, 3], [17, 65536, 2], [8, 65536, 2], [7, 100, 7]] as const) {
    const rows = Array.from({ length: count }, (_, id) => ({ id, text: "x".repeat(size) }))
    const page = capResult({ rows, cursorFor, nextCursor: "reader" })
    assert.deepEqual(page, {
      rows: rows.slice(0, kept), truncated: kept < count, nextCursor: kept < count ? { after: kept - 1 } : "reader",
    })
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MAX_BYTES)
  }
})

test("history avoids serializing the rest once eight rows exceed the byte cap", () => {
  const rows = Array.from({ length: 200 }, (_, id) => ({
    id, text: "界".repeat(12000),
    toJSON() {
      assert.ok(id < 8)
      return this.text
    },
  }))
  assert.deepEqual(capResult({ rows }).rows, rows.slice(0, 6))
})
