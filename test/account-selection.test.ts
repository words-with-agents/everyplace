import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { safeParse } from "valibot"
import { createWorkspace, deviceSync, getWorkspace, machineFromToken, restrictToSkills, setAccountSelection, updateMachine } from "../server/utils/everyplace.ts"
import { MachineBody } from "../server/utils/everyplace-schemas.ts"
import { pairComputer, testDb, testKeys } from "./helpers.ts"
// @ts-expect-error plain JavaScript package
import { accounts, readSelection, saveSelection } from "../cli/src/accounts.mjs"

const reported = { skills: {}, routing: { claude: "default", codex: "default" }, claudeAccounts: ["max-1", "max-2"] }

async function setup() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => pairComputer(db, "owner", id, "Laptop")
  const sync = async (token: string, report: Record<string, unknown> = {}) => deviceSync(db, await machineFromToken(db, testKeys(db), "Bearer " + token), { applied: 0, since: 0, setup: reported, ...report } as any)
  return { db, id, pair, sync }
}

test("a computer gets its own pick on sync, without being the primary or a Teleproxy user", async () => {
  const { db, id, pair, sync } = await setup()
  await pair()
  const laptop = await pair()
  await assert.rejects(updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } }), /No Claude account named max-2/)
  assert.deepEqual((await sync(laptop.token, { accountSelection: true }) as any).accountSelection, {})
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } })
  assert.deepEqual((await sync(laptop.token, { accountSelection: true }) as any).accountSelection, { claude: "max-2" })
  assert.equal("accountSelection" in await sync(laptop.token), false)
  await assert.rejects(setAccountSelection(db, await machineFromToken(db, testKeys(db), "Bearer " + laptop.token), { claude: "max-9" }), /No Claude account named max-9/)
  assert.deepEqual(await setAccountSelection(db, await machineFromToken(db, testKeys(db), "Bearer " + laptop.token), { claude: "max-1" }), { accountSelection: { claude: "max-1" } })
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } })
  const listed = (await getWorkspace(db, "owner", id)).machines.find(m => m.id === laptop.machineId)
  assert.deepEqual(listed?.accountSelection, { claude: "max-2" })
})

test("only a valid alias is accepted, and a skills-only computer gets nothing", async () => {
  for (const claude of ["", "Max 1", "auto", "../x", "a".repeat(49)])
    assert.equal(safeParse(MachineBody, { accountSelection: { claude } }).success, false, claude)
  assert.equal(safeParse(MachineBody, { accountSelection: { claude: "max-1", codex: "x" } }).success, false)
  assert.equal(safeParse(MachineBody, { accountSelection: {} }).success, true)
  const { db, id, pair, sync } = await setup()
  const laptop = await pair()
  await sync(laptop.token)
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1" } })
  await restrictToSkills(db, laptop.machineId)
  assert.equal("accountSelection" in await sync(laptop.token, { accountSelection: true }), false)
})

test("the computer keeps the file the launchers read, and leaves it alone when nothing changed", async () => {
  const pool = mkdtempSync(join(tmpdir(), "selection-"))
  try {
    await saveSelection(pool, {})
    assert.equal(existsSync(join(pool, "selection.json")), false)
    await saveSelection(pool, { claude: "max-1" })
    const file = join(pool, "selection.json")
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const { ino } = statSync(file)
    await saveSelection(pool, { claude: "max-1" })
    assert.equal(statSync(file).ino, ino)
    await saveSelection(pool, { claude: "bad alias" })
    assert.deepEqual(readSelection(pool), { claude: "max-1" })
    await saveSelection(pool, {})
    assert.deepEqual(readSelection(pool), {})
    assert.equal(readFileSync(file, "utf8"), "{}")
  } finally {
    rmSync(pool, { recursive: true, force: true })
  }
})

test("accounts use checks the name, tells the server first, then writes the file", async () => {
  const pool = mkdtempSync(join(tmpdir(), "selection-"))
  try {
    for (const alias of ["max-1", "max-2"]) {
      mkdirSync(join(pool, "claude", alias), { recursive: true, mode: 0o700 })
      writeFileSync(join(pool, "claude", alias, "launch.mjs"), "")
    }
    const sent: unknown[] = []
    const log: string[] = []
    const post = async (...args: unknown[]) => void sent.push(args.slice(1, 3))
    const run = (...argv: string[]) => accounts(argv, { pool, config: { server: "https://example.test", token: "lo_x" }, post, log: (line: string) => log.push(line) })
    await assert.rejects(run("use", "claude", "max-9"), /No Claude account named max-9/)
    await assert.rejects(run("use", "codex", "max-1"), /Use everyplace accounts/)
    assert.deepEqual(sent, [])
    await run("use", "claude", "max-2")
    assert.deepEqual(sent, [["/api/device/account-selection", { claude: "max-2" }]])
    assert.deepEqual(readSelection(pool), { claude: "max-2" })
    await run()
    assert.match(log.at(-1)!, /^claude: max-2 {2}\(signed in: max-1, max-2\)$/)
    const failing = accounts(["use", "claude", "auto"], { pool, config: { server: "x", token: "t" }, post: async () => { throw new Error("offline") }, log: () => {} })
    await assert.rejects(failing, /offline/)
    assert.deepEqual(readSelection(pool), { claude: "max-2" })
    await run("use", "claude", "auto")
    assert.deepEqual(readSelection(pool), {})
    const pooled: unknown[] = []
    const login = (...argv: string[]) => accounts(argv, { pool, config: null, post, log: () => {}, runPool: async (...args: unknown[]) => { pooled.push(args); return 0 } })
    await assert.rejects(login("login", "claude", "Max 1"), /account name/)
    assert.equal(await login("login", "claude", "max-3"), 0)
    await login("logout", "claude", "max-3")
    assert.deepEqual(pooled, [[["login", "claude", "max-3"], pool], [["logout", "claude", "max-3"], pool]])
  } finally {
    rmSync(pool, { recursive: true, force: true })
  }
})

test("paired login then use refreshes stale setup and upgrades the installed T3 launcher without a service", async t => {
  const pool = mkdtempSync(join(tmpdir(), "selection-"))
  t.after(() => rmSync(pool, { recursive: true, force: true }))
  const home = join(pool, "claude", "studio")
  const launcher = join(pool, "claude", "auto.mjs")
  const { db, pair, sync } = await setup()
  const laptop = await pair()
  await sync(laptop.token)
  const config = { ...laptop, server: "https://example.test" }
  const runPool = async () => {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, "launch.mjs"), "")
    return 0
  }
  const post = async (_server: string, _path: string, body: { claude: string }) =>
    setAccountSelection(db, await machineFromToken(db, testKeys(db), "Bearer " + laptop.token), body)
  const refresh = () => sync(laptop.token, { setup: { ...reported, claudeAccounts: ["studio"] } })
  const run = (action: string) => accounts([action, "claude", "studio"], { pool, config, runPool, post, refresh, log() {} })
  await run("login")
  writeFileSync(launcher, "throw Error('Teleproxy control socket unavailable')", { mode: 0o700 })
  await run("use")
  const installed = await import(launcher)
  t.mock.method(process, "execve", (_file: string, _args?: readonly string[], env?: NodeJS.ProcessEnv) => {
    assert.equal(env?.CLAUDE_CONFIG_DIR, home)
    throw new Error("launch intercepted")
  })
  await assert.rejects(installed.runPoolClaude(pool, ["-p", "hello"], { HOME: pool }), /launch intercepted/)
})
