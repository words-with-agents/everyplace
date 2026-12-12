import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { claimPairing, createPairing, listWorkspaces, machineFromToken } from "../server/utils/loadout.ts"
import { UsageBody } from "../server/utils/loadout-schemas.ts"
import { saveUsage, workspaceUsage } from "../server/utils/usage.ts"
import { testDb } from "./helpers.ts"

test("usage stays local until a paired sync explicitly shares it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "loadout-cli-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { LOADOUT_TEST_HOME: home, LOADOUT_HOME: data }
  const lines: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => lines.push(line) })
  const db = testDb()
  const [ws] = await listWorkspaces(db, "owner")
  const pairing = await claimPairing(db, (await createPairing(db, "owner", ws!.id)).code, "Studio")
  const folder = join(home, ".claude", "projects", "private-project")
  mkdirSync(folder, { recursive: true })
  const sessionId = "private-session"
  const ts = Date.now()
  const events = [
    { type: "assistant", sessionId, timestamp: ts - 1000, message: { content: [
      { type: "tool_use", id: "x", name: "mcp__github__search", input: { password: "private-value" } },
      { type: "tool_use", id: "y", name: "Skill", input: { skill: "plugin:check" } },
    ] } },
    { type: "user", sessionId, timestamp: ts, message: { content: [
      { type: "tool_result", tool_use_id: "x", content: "private-output", is_error: true },
    ] } },
  ]
  writeFileSync(join(folder, "session.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  let uploads = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const machine = await machineFromToken(db, new Headers(init.headers).get("authorization"))
    if (url.pathname === "/api/device/sync") return Response.json({ revision: 1 })
    assert.equal(url.pathname, "/api/device/usage")
    assert.doesNotMatch(String(init.body), /private-|sessionId|token|password/)
    const body = parse(UsageBody, JSON.parse(String(init.body)))
    uploads++
    if (uploads === 1) return Response.json({}, { status: 503 })
    return Response.json(await saveUsage(db, machine.id, body))
  })
  mkdirSync(data)
  writeFileSync(join(data, "config.json"), JSON.stringify({ ...pairing, server: "https://example.test" }))
  assert.equal(await run("sync"), 0)
  assert.ok(!existsSync(join(data, "usage")))
  assert.equal(await run("usage", "--json"), 0)
  assert.match(lines.at(-1)!, /search/)
  assert.doesNotMatch(lines.join(" "), /private-/)
  assert.equal(uploads, 0)
  assert.equal(await run("sync", "--share-usage"), 1)
  assert.equal(await run("sync", "--share-usage"), 0)
  assert.equal(await run("sync", "--share-usage"), 0)
  assert.equal(uploads, 2)
  const { rows } = await workspaceUsage(db, "owner", ws!.id)
  assert.equal(rows.length, 3)
  assert.equal(rows.find(r => r.kind === "mcp")?.durationMs, 1000)
  assert.equal(rows.find(r => r.kind === "mcp")?.errors, 1)
})
