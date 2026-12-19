import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { safeParse } from "valibot"
import { claimPairing, createPairing, createWorkspace, deviceSync, getWorkspace, machineFromToken, restrictToSkills, updateMachine } from "../server/utils/everyplace.ts"
import { formatAccountQuotaHint, pinnedComputers } from "../shared/account-selection.ts"
import { MachineBody, SyncBody } from "../server/utils/everyplace-schemas.ts"
import { testDb } from "./helpers.ts"
// @ts-expect-error plain JavaScript package
import { accounts, readSelection, saveSelection } from "../cli/src/accounts.mjs"
// @ts-expect-error plain JavaScript package
import { codexPoolAccounts, machineSetup, poolQuotas } from "../cli/src/setup.mjs"

async function setup() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => claimPairing(db, (await createPairing(db, "owner", id)).code, "Laptop")
  const sync = async (token: string, report = {}) => deviceSync(db, await machineFromToken(db, "Bearer " + token), { applied: 0, since: 0, ...report })
  return { db, id, pair, sync }
}

test("a computer gets its own pick on sync, without being the primary or a Teleproxy user", async () => {
  const { db, id, pair, sync } = await setup()
  await pair()
  const laptop = await pair()
  assert.deepEqual((await sync(laptop.token, { accountSelection: true }) as any).accountSelection, {})
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } })
  assert.deepEqual((await sync(laptop.token, { accountSelection: true }) as any).accountSelection, { claude: "max-2" })
  assert.equal("accountSelection" in await sync(laptop.token), false)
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
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1" } })
  await restrictToSkills(db, laptop.machineId)
  assert.equal("accountSelection" in await sync(laptop.token, { accountSelection: true }), false)
})

test("the computer keeps the file the launchers read, and leaves it alone when nothing changed", () => {
  const pool = mkdtempSync(join(tmpdir(), "selection-"))
  try {
    saveSelection(pool, {})
    assert.equal(existsSync(join(pool, "selection.json")), false)
    saveSelection(pool, { claude: "max-1" })
    const file = join(pool, "selection.json")
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const { ino } = statSync(file)
    saveSelection(pool, { claude: "max-1" })
    assert.equal(statSync(file).ino, ino)
    saveSelection(pool, { claude: "bad alias" })
    assert.deepEqual(readSelection(pool), { claude: "max-1" })
    saveSelection(pool, {})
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
      mkdirSync(join(pool, "claude", alias), { recursive: true })
      writeFileSync(join(pool, "claude", alias, "launch.mjs"), "")
    }
    const sent: unknown[] = []
    const log: string[] = []
    const post = async (...args: unknown[]) => void sent.push(args.slice(1, 3))
    const run = (...argv: string[]) => accounts(argv, { pool, config: { server: "https://example.test", token: "lo_x" }, post, log: (line: string) => log.push(line) })
    await assert.rejects(run("use", "claude", "max-9"), /No Claude account named max-9/)
    await assert.rejects(run("use", "gemini", "max-1"), /Use everyplace accounts/)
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
    mkdirSync(join(pool, "claude", "max-1"), { recursive: true })
    writeFileSync(join(pool, "claude", "max-1", "launch.mjs"), "")

    const sent: unknown[] = []
    const log: string[] = []
    const post = async (...args: unknown[]) => void sent.push(args.slice(1, 3))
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

    await run("login", "codex", "work")
    assert.match(log.at(-1)!, /Everyplace Codex launcher: .*codex\/launch\.mjs/)
    assert.equal(realpathSync(join(pool, "codex", "work", "config.toml")), realpathSync(join(home, ".codex", "config.toml")))
    await assert.rejects(run("login", "codex", "work"), /unused Codex account name/)

    // A symlinked auth.json is ignored by inventory.
    mkdirSync(join(pool, "codex", "bad"), { recursive: true })
    symlinkSync(join(pool, "codex", "work", "auth.json"), join(pool, "codex", "bad", "auth.json"))
    assert.deepEqual(codexPoolAccounts(pool), ["work"])
    assert.deepEqual(machineSetup(join(root, "store"), home, { TELEPROXY_POOL_DIR: pool }).codexAccounts, ["work"])

    await run("use", "claude", "max-1")
    await run("use", "codex", "work")
    assert.deepEqual(readSelection(pool), { claude: "max-1", codex: "work" })
    assert.deepEqual(sent.at(-1), ["/api/device/account-selection", { claude: "max-1", codex: "work" }])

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

test("pinnedComputers names full computers pinned to a provider account", () => {
  const machines = [
    { name: "Slimbook", skillsOnly: false, accountSelection: { claude: "max-1", codex: "work" } },
    { name: "Laptop", skillsOnly: false, accountSelection: { claude: "max-1" } },
    { name: "Phone", skillsOnly: true, accountSelection: { claude: "max-1" } },
    { name: "Server", skillsOnly: false, accountSelection: { claude: "max-2" } },
  ]
  assert.deepEqual(pinnedComputers(machines, "claude", "max-1"), ["Slimbook", "Laptop"])
  assert.deepEqual(pinnedComputers(machines, "codex", "work"), ["Slimbook"])
  assert.deepEqual(pinnedComputers(machines, "antigravity", "max-1"), [])
})
