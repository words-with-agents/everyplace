import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadMachineKey } from "fleetlink/pairing"
import test from "node:test"
import operations from "../server/operations/everyplace.ts"
import { createWorkspace, deviceSync, machineFromToken, restrictToSkills, setPrimary, teleproxyServer } from "../server/utils/everyplace.ts"
import { fallbackRules, maxFallbackRules, type ClaudeFallbackRule } from "../packages/teleproxy/src/claude-fallback.ts"
import { testDb, testKeys, pairComputer } from "./helpers.ts"
// @ts-expect-error plain JavaScript package
import { shareQuotas } from "../cli/src/teleproxy.mjs"

const rule = { appliesTo: "sdk", remainingPercent: 5 } as const

const rules: ClaudeFallbackRule[] = [
  { from: "fable", to: "opus", appliesTo: "sdk", remainingPercent: 20 },
  { from: "fable", to: "sonnet", appliesTo: "all", remainingPercent: 0 },
  { from: "opus", to: "haiku", appliesTo: "cli", remainingPercent: 10 },
]

test("ViteHub CLI and MCP share one strict, confirmed fallback edit", async () => {
  const read = operations.find(o => o.name === "everyplace.claude-fallback")
  const write = operations.find(o => o.name === "everyplace.set-claude-fallback")
  assert.equal(read?.kind, "read")
  assert.equal(write?.kind, "destructive")
  assert.ok(write)
  assert.equal(write.exclude?.mcp, undefined)
  const input = { id: "ws_test", machineId: "mc_a", revision: 0 }
  const validate = (value: unknown) => write.input["~standard"].validate(value)
  for (const value of [null, rule, { appliesTo: "all", remainingPercent: 0 }, { appliesTo: "cli", remainingPercent: 99 }])
    assert.ok(!(await validate({ ...input, rule: value })).issues)
  for (const value of [{ ...rule, appliesTo: "anything" }, { ...rule, command: "bad" }, ...[-1, 0.1, 100].map(remainingPercent => ({ ...rule, remainingPercent }))])
    assert.ok((await validate({ ...input, rule: value })).issues)
  assert.ok((await validate({ ...input, rule, revision: undefined })).issues)
  assert.ok(!(await validate({ ...input, rule: rules })).issues)
  assert.deepEqual(fallbackRules(rule), [{ ...rule, from: "fable", to: "sonnet" }])
  assert.deepEqual(fallbackRules(rules), rules)
  const first = rules[0]!
  for (const invalid of [[], [rule], [null], Array(maxFallbackRules + 1).fill(first),
    [first, { ...first, from: "other" }], [{ ...first, to: "fable" }], [{ ...first, to: "--help" }],
    [{ ...first, remainingPercent: -1 }], [{ ...first, appliesTo: "t3" }], [{ ...first, command: "bad" }]]) {
    assert.ok((await validate({ ...input, rule: invalid })).issues)
    assert.deepEqual(fallbackRules(invalid), [])
  }
})

test("only a full primary can receive its own revision-checked rule", async () => {
  const { claudeFallback } = await import("../server/utils/claude-fallback.ts")
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => pairComputer(db, "owner", id, "Server")
  const first = await pair()
  const second = await pair()
  const initial = { machineId: first.machineId, revision: 0, rule: null, allowDeviceEdits: false }
  const save = { ...initial, rule }
  const read = () => claudeFallback(db, "owner", id, "owner")
  const delivered = () => teleproxyServer(db, testKeys(db), "Bearer " + first.token, "owner")
  assert.deepEqual(await read(), { ...initial, machineId: null })
  await setPrimary(db, "owner", id, first.machineId, null)
  for (const edit of [undefined, save]) {
    await assert.rejects(claudeFallback(db, "other", id, "other", edit), { status: 404 })
    await assert.rejects(claudeFallback(db, "owner", id, "", edit), { status: 403 })
  }
  assert.deepEqual(await read(), initial)
  const saved = await claudeFallback(db, "owner", id, "owner", save)
  assert.deepEqual(saved, { ...save, revision: 1 })
  assert.deepEqual(await read(), saved)
  assert.deepEqual((await delivered()).claudeFallback, rule)
  await assert.rejects(claudeFallback(db, "owner", id, "owner", initial), { status: 409 })
  await setPrimary(db, "owner", id, second.machineId, first.machineId)
  assert.deepEqual(await read(), { ...initial, machineId: second.machineId })
  await assert.rejects(claudeFallback(db, "owner", id, "owner", { ...initial, revision: 1 }), { status: 409 })
  await setPrimary(db, "owner", id, first.machineId, second.machineId)
  assert.deepEqual(await read(), saved)
  await claudeFallback(db, "owner", id, "owner", { ...initial, revision: 1 })
  assert.deepEqual(await read(), { ...initial, revision: 2 })
  await claudeFallback(db, "owner", id, "owner", { ...save, revision: 2 })
  await restrictToSkills(db, first.machineId)
  assert.equal((await delivered()).claudeFallback, undefined)
  await assert.rejects(claudeFallback(db, "owner", id, "owner", { ...save, revision: 3 }), { status: 409 })
})

test("every full computer with a Claude pool follows the primary's rule through sync", async () => {
  const { claudeFallback } = await import("../server/utils/claude-fallback.ts")
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => pairComputer(db, "owner", id, "Computer")
  const primary = await pair()
  const other = await pair()
  const poll = async (pool = true) => (await deviceSync(db, (await machineFromToken(db, testKeys(db), "Bearer " + other.token))!, { applied: 0, since: 0, ...(pool && { claudeFallback: true }) }))!
  assert.equal("claudeFallback" in await poll(), false)
  await setPrimary(db, "owner", id, primary.machineId, null)
  assert.equal((await poll()).claudeFallback, null)
  await claudeFallback(db, "owner", id, "owner", { machineId: primary.machineId, revision: 0, rule, allowDeviceEdits: false })
  assert.deepEqual((await poll()).claudeFallback, rule)
  assert.equal("claudeFallback" in await poll(false), false)
  await restrictToSkills(db, other.machineId)
  assert.equal("claudeFallback" in await poll(), false)
})

test("native reporting renews and removes the fallback without changing older servers", async t => {
  const poolDir = mkdtempSync(join(tmpdir(), "fallback-"))
  const file = join(poolDir, "claude-fallback.json")
  const server = createServer((req, res) => {
    assert.equal(req.url, "/auth-files")
    req.resume()
    res.end('{"files":[]}')
  })
  server.listen(join(poolDir, "control.sock"))
  await once(server, "listening")
  t.after(() => { server.close(); rmSync(poolDir, { recursive: true, force: true }) })
  const bodies: { link?: string }[] = []
  const share = (claudeFallback?: unknown) => shareQuotas({
    poolDir, config: { token: "device" }, data: poolDir, log() {},
    post: async (_server: string, _path: string, body: { link?: string }) => { bodies.push(body); return { stored: true, claudeFallback } },
  })
  await share()
  assert.equal(bodies[0]!.link, undefined)
  mkdirSync(join(poolDir, "link"))
  const key = await loadMachineKey(join(poolDir, "link", "machine-key.json"))
  await share()
  assert.equal(bodies[1]!.link, key.thumbprint)
  assert.equal(existsSync(file), false)
  await share(rule)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), rule)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  utimesSync(file, 1, 1)
  await share(rule)
  assert.ok(statSync(file).mtimeMs > 1000)
  await share(rules)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), rules)
  await share(null)
  assert.equal(existsSync(file), false)
  await share({ appliesTo: "all", remainingPercent: 110 })
  assert.equal(existsSync(file), false)
})

test("only an authorized full primary can change its rule, never its edit grant", async () => {
  const { claudeFallback, deviceClaudeFallback } = await import("../server/utils/claude-fallback.ts")
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => pairComputer(db, "owner", id, "Server")
  const first = await pair()
  const other = await pair()
  const auth = "Bearer " + first.token
  const owner = (allowDeviceEdits: boolean, revision: number) =>
    claudeFallback(db, "owner", id, "owner", { machineId: first.machineId, revision, rule: null, allowDeviceEdits })
  const edit = { machineId: first.machineId, revision: 0, rule, confirm: true } as const
  await setPrimary(db, "owner", id, first.machineId, null)
  assert.deepEqual(await deviceClaudeFallback(db, testKeys(db), auth, "owner", {}), { machineId: first.machineId, revision: 0, rule: null })
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "owner", edit), { status: 403 })
  await owner(true, 0)
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), "Bearer " + other.token, "owner", {}), { status: 403 })
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "", {}), { status: 403 })
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "owner", { ...edit, machineId: other.machineId }), { status: 403 })
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "owner", edit), { status: 409 })
  const saved = await deviceClaudeFallback(db, testKeys(db), auth, "owner", { ...edit, revision: 1, rule: rules })
  assert.deepEqual(saved, { machineId: first.machineId, revision: 2, rule: rules })
  assert.deepEqual((await teleproxyServer(db, testKeys(db), auth, "owner")).claudeFallback, rules)
  const reordered = { ...saved, rule: rules.toReversed() }
  assert.deepEqual(await claudeFallback(db, "owner", id, "owner", reordered), { ...reordered, revision: 3, allowDeviceEdits: true })
  assert.deepEqual((await deviceClaudeFallback(db, testKeys(db), auth, "owner", {})).rule, reordered.rule)
  await deviceClaudeFallback(db, testKeys(db), auth, "owner", { ...edit, revision: 3, rule: null })
  await owner(false, 4)
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "owner", { ...edit, revision: 5 }), { status: 403 })
  await restrictToSkills(db, first.machineId)
  await assert.rejects(deviceClaudeFallback(db, testKeys(db), auth, "owner", {}), { status: 403 })
})
