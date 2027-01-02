import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { safeParse } from "valibot"
import { createWorkspace, deviceSync, getWorkspace, machineFromToken, restrictToSkillsFromToken, setAccountSelectionFromToken, updateMachine } from "../server/utils/everyplace.ts"
import { formatAccountQuotaHint, computersUsingAlias } from "../shared/account-selection.ts"
import { MachineBody, SyncBody } from "../server/utils/everyplace-schemas.ts"
import { pairComputer, testDb, byId } from "./helpers.ts"
// @ts-expect-error plain JavaScript package
import { accounts, readSelection, saveSelection } from "../cli/src/accounts.mjs"
// @ts-expect-error plain JavaScript package
import { codexPoolAccounts, machineSetup, poolQuotas } from "../cli/src/setup.mjs"

const reported = { skills: {}, routing: { claude: "default", codex: "default" }, claudeAccounts: ["max-1", "max-2"] }

async function setup() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => pairComputer(db, "owner", id, "Laptop")
  const sync = async (token: string, report: Record<string, unknown> = {}) => deviceSync(db, await machineFromToken(db, "Bearer " + token), { applied: 0, since: 0, setup: reported, ...report } as any)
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
  await assert.rejects(setAccountSelectionFromToken(db, byId(await machineFromToken(db, "Bearer " + laptop.token)), { claude: "max-9" }), /No Claude account named max-9/)
  await assert.rejects(updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { codex: "work" } }), /No Codex account named work/)
  await sync(laptop.token, { setup: { ...reported, codexAccounts: ["work"] } })
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { codex: "work" } })
  assert.deepEqual(await setAccountSelectionFromToken(db, byId(await machineFromToken(db, "Bearer " + laptop.token)), { claude: "max-1" }), { accountSelection: { claude: "max-1" } })
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } })
  const listed = (await getWorkspace(db, "owner", id)).machines.find(m => m.id === laptop.machineId)
  assert.deepEqual(listed?.accountSelection, { claude: "max-2" })
})

test("only a valid alias is accepted, and a skills-only computer gets nothing", async () => {
  for (const claude of ["", "Max 1", "auto", "../x", "a".repeat(49)]) {
    assert.equal(safeParse(MachineBody, { accountSelection: { claude } }).success, false, claude)
    assert.equal(safeParse(MachineBody, { accountSelection: { codex: claude } }).success, false, claude)
  }
  assert.equal(safeParse(MachineBody, { accountSelection: { claude: "max-1", codex: "work" } }).success, true)
  assert.equal(safeParse(MachineBody, { accountSelection: { claude: "max-1", gemini: "x" } }).success, false)
  assert.equal(safeParse(MachineBody, { accountSelection: {} }).success, true)
  const { db, id, pair, sync } = await setup()
  const laptop = await pair()
  await sync(laptop.token)
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1" } })
  await restrictToSkillsFromToken(db, byId(laptop.machineId))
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

function selectionServer() {
  const sent: unknown[] = []
  const accountSelection: Record<string, string> = {}
  const post = async (_server: string, path: string, body: { provider: string; choice: string }) => {
    sent.push([path, body])
    if (body.choice === "auto") delete accountSelection[body.provider]
    else accountSelection[body.provider] = body.choice
    return { accountSelection }
  }
  return { sent, post, accountSelection }
}

test("an empty account pool explains how to sign in without contacting a provider or server", async () => {
  const pool = mkdtempSync(join(tmpdir(), "selection-"))
  try {
    const log: string[] = []
    const unexpected = () => assert.fail("unexpected account call")
    const run = (...argv: string[]) => accounts(argv, {
      pool, config: { server: "https://example.test", token: "lo_x" },
      post: unexpected, refresh: unexpected, runPool: unexpected, codexLogin: unexpected,
      log: (line: string) => log.push(line),
    })
    assert.equal(await run(), 0)
    for (const provider of ["claude", "codex"]) {
      assert.ok(log.some(line => line.includes(`everyplace accounts login ${provider} `)))
      await assert.rejects(run("use", provider, "work"), new RegExp(`everyplace accounts login ${provider} work`))
    }
    // A broken directory for the other provider must not hide the sign-in instructions.
    writeFileSync(join(pool, "codex"), "")
    await assert.rejects(run("use", "claude", "work"), /everyplace accounts login claude work/)
    assert.equal(existsSync(join(pool, "selection.json")), false)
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
    const { sent, post } = selectionServer()
    const log: string[] = []
    const run = (...argv: string[]) => accounts(argv, { pool, config: { server: "https://example.test", token: "lo_x" }, post, log: (line: string) => log.push(line) })
    await assert.rejects(run("use", "claude", "max-9"), /No Claude account named max-9/)
    await assert.rejects(run("use", "gemini", "max-1"), /Use everyplace accounts/)
    assert.deepEqual(sent, [])
    await run("use", "claude", "max-2")
    assert.deepEqual(sent, [["/api/device/account-selection", { provider: "claude", choice: "max-2" }]])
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

test("Codex shadow-home login, selection, setup reporting, and logout preserve Claude selection", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-accounts-"))
  const home = join(root, "home")
  const pool = join(root, "pool")
  try {
    mkdirSync(join(home, ".codex"), { recursive: true })
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n')
    mkdirSync(join(pool, "claude", "max-1"), { recursive: true, mode: 0o700 })
    writeFileSync(join(pool, "claude", "max-1", "launch.mjs"), "")

    const { sent, post, accountSelection } = selectionServer()
    const log: string[] = []
    const codexLogin = async (shadow: string) => {
      writeFileSync(join(shadow, "auth.json"), '{"tokens":{}}', { mode: 0o600 })
      return 0
    }
    const run = (...argv: string[]) => accounts(argv, {
      pool,
      home,
      env: { HOME: home },
      config: { server: "https://example.test", token: "lo_x" },
      post,
      log: (line: string) => log.push(line),
      codexLogin,
    })

    writeFileSync(join(pool, "codex-taken.json"), "{}")
    await assert.rejects(run("login", "codex", "taken"), /Teleproxy already has a Codex account named taken/)
    assert.equal(existsSync(join(pool, "codex", "taken")), false)
    await run("login", "codex", "work")
    assert.match(log.at(-1)!, /Everyplace Codex launcher: .*codex\/launch\.mjs/)
    assert.equal(realpathSync(join(pool, "codex", "work", "config.toml")), realpathSync(join(home, ".codex", "config.toml")))
    await assert.rejects(run("login", "codex", "work"), /unused Codex account name/)

    // A symlinked auth.json is ignored by inventory.
    mkdirSync(join(pool, "codex", "bad"), { recursive: true })
    symlinkSync(join(pool, "codex", "work", "auth.json"), join(pool, "codex", "bad", "auth.json"))
    assert.deepEqual(codexPoolAccounts(pool), ["work"])
    assert.deepEqual(machineSetup(join(root, "store"), home, { TELEPROXY_POOL_DIR: pool }).codexAccounts, ["work"])

    accountSelection.claude = "max-1" // Settings changed before the next sync.
    await run("use", "codex", "work")
    assert.deepEqual(readSelection(pool), { claude: "max-1", codex: "work" })
    assert.deepEqual(sent.at(-1), ["/api/device/account-selection", { provider: "codex", choice: "work" }])

    log.length = 0
    await run()
    assert.deepEqual(log, [
      "claude: max-1  (signed in: max-1)",
      "codex: work  (signed in: work)",
    ])

    await run("use", "claude", "auto")
    assert.deepEqual(readSelection(pool), { codex: "work" })

    log.length = 0
    await run("codex", "--launcher")
    assert.equal(log[0], join(pool, "codex", "launch.mjs"))
    assert.equal(statSync(log[0]!).mode & 0o777, 0o700)

    await run("logout", "codex", "work")
    assert.equal(codexPoolAccounts(pool), undefined)
    assert.equal(existsSync(join(home, ".codex", "config.toml")), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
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
    setAccountSelectionFromToken(db, byId(await machineFromToken(db, "Bearer " + laptop.token)), body)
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

test("Settings and device edits can clear stale pins independently", async () => {
  const { db, id, pair, sync } = await setup()
  const laptop = await pair()
  const device = await machineFromToken(db, "Bearer " + laptop.token)
  const settings = (accountSelection: { claude?: string; codex?: string }) =>
    updateMachine(db, "owner", id, laptop.machineId, { accountSelection })
  for (const edit of [settings, (value: { claude?: string; codex?: string }) => setAccountSelectionFromToken(db, byId(device), value)]) {
    await sync(laptop.token, { setup: { ...reported, codexAccounts: ["work"] } })
    await settings({ claude: "max-1" })
    assert.deepEqual(await setAccountSelectionFromToken(db, byId(device), { provider: "codex", choice: "work" }), {
      accountSelection: { claude: "max-1", codex: "work" },
    })
    const setupWithoutAccounts = { ...reported, claudeAccounts: [] }
    await sync(laptop.token, { setup: setupWithoutAccounts })
    await assert.rejects(edit({ codex: "missing" }), /No Codex account/)
    await edit({ codex: "work" })
    await edit({})
    assert.deepEqual((await sync(laptop.token, { accountSelection: true }) as any).accountSelection, {})
  }
})

test("setup reports local Claude status-line quotas without the Teleproxy service", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-quotas-"))
  const home = join(root, "home")
  const pool = join(root, "pool")
  try {
    const now = Date.now()
    for (const alias of ["max-1", "max-2", "expired", "future"]) {
      mkdirSync(join(pool, "claude", alias), { recursive: true })
      writeFileSync(join(pool, "claude", alias, "launch.mjs"), "")
    }
    writeFileSync(join(pool, "claude", "max-1", "everyplace-quota.json"), JSON.stringify({
      checked: now - 5_000,
      session: { left: 40, renews: now + 3_600_000 },
      week: { left: 82, renews: now + 86_400_000 },
    }))
    writeFileSync(join(pool, "claude", "max-2", "everyplace-quota.json"), JSON.stringify({
      checked: now - 5_000,
      session: { left: 90, renews: now - 1_000 },
      week: { left: 15, renews: now + 86_400_000 },
    }))
    writeFileSync(join(pool, "claude", "expired", "everyplace-quota.json"), JSON.stringify({
      checked: now - 5_000,
      session: { left: 50, renews: now - 1_000 },
    }))
    writeFileSync(join(pool, "claude", "future", "everyplace-quota.json"), JSON.stringify({
      checked: now + 60_000,
      session: { left: 50, renews: now + 3_600_000 },
    }))

    const quotas = poolQuotas(pool, ["expired", "future", "max-1", "max-2"], now)
    assert.deepEqual(quotas, [
      { alias: "max-1", session: { left: 40, renews: now + 3_600_000 }, week: { left: 82, renews: now + 86_400_000 } },
      { alias: "max-2", week: { left: 15, renews: now + 86_400_000 } },
    ])

    const setup = machineSetup(join(root, "store"), home, { TELEPROXY_POOL_DIR: pool })
    assert.equal(safeParse(SyncBody, { applied: 0, since: 0, setup }).success, true)
    assert.equal(setup.claudeQuotas?.length, 2)

    assert.equal(formatAccountQuotaHint(quotas![0], now), "5h 40% left")
    assert.equal(formatAccountQuotaHint(quotas![1], now), "7d 15% left")
    assert.equal(formatAccountQuotaHint({ session: { left: 0, renews: now + 1000 }, week: { left: 0, renews: now + 5000 } }, now), "7d 0% left")
    assert.equal(formatAccountQuotaHint({ session: { left: 50, renews: now - 1 } }, now), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("computersUsingAlias names full computers selecting the same provider alias", () => {
  const machines = [
    { name: "Slimbook", skillsOnly: false, accountSelection: { claude: "max-1", codex: "work" } },
    { name: "Laptop", skillsOnly: false, accountSelection: { claude: "max-1", codex: "work" } },
    { name: "Phone", skillsOnly: true, accountSelection: { claude: "max-1" } },
    { name: "Server", skillsOnly: false, accountSelection: { claude: "max-2" } },
  ]
  assert.deepEqual(computersUsingAlias(machines, "claude", "max-1"), ["Slimbook", "Laptop"])
  assert.deepEqual(computersUsingAlias(machines, "codex", "work"), ["Slimbook", "Laptop"])
  assert.deepEqual(computersUsingAlias(machines, "antigravity", "max-1"), [])
})
