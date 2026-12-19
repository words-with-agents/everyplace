import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { safeParse } from "valibot"
import { claimPairing, createPairing, createWorkspace, deviceSync, getWorkspace, machineFromToken, restrictToSkills, setAccountSelection, updateMachine } from "../server/utils/everyplace.ts"
import { MachineBody } from "../server/utils/everyplace-schemas.ts"
import { testDb } from "./helpers.ts"
// @ts-expect-error plain JavaScript package
import { accounts, readSelection, saveSelection } from "../cli/src/accounts.mjs"
// @ts-expect-error plain JavaScript package
import { codexCommand } from "../cli/src/codex-launch.mjs"

const reported = { skills: {}, routing: { claude: "default", codex: "default" }, claudeAccounts: ["max-1", "max-2"] }

async function setup() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => claimPairing(db, (await createPairing(db, "owner", id)).code, "Laptop")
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
  await assert.rejects(setAccountSelection(db, await machineFromToken(db, "Bearer " + laptop.token), { claude: "max-9" }), /No Claude account named max-9/)
  assert.deepEqual(await setAccountSelection(db, await machineFromToken(db, "Bearer " + laptop.token), { claude: "max-1" }), { accountSelection: { claude: "max-1" } })
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-2" } })
  const listed = (await getWorkspace(db, "owner", id)).machines.find(m => m.id === laptop.machineId)
  assert.deepEqual(listed?.accountSelection, { claude: "max-2" })
})

test("only a valid alias is accepted, and a skills-only computer gets nothing", async () => {
  for (const claude of ["", "Max 1", "auto", "../x", "a".repeat(49)])
    assert.equal(safeParse(MachineBody, { accountSelection: { claude } }).success, false, claude)
  assert.equal(safeParse(MachineBody, { accountSelection: { claude: "max-1", gemini: "x" } }).success, false)
  assert.equal(safeParse(MachineBody, { accountSelection: { claude: "max-1", codex: "work" } }).success, true)
  assert.equal(safeParse(MachineBody, { accountSelection: {} }).success, true)
  const { db, id, pair, sync } = await setup()
  const laptop = await pair()
  await sync(laptop.token)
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
    await assert.rejects(run("use", "codex", "max-1"), /No Codex account named max-1/)
    await assert.rejects(run("use", "gemini", "max-1"), /Use everyplace accounts/)
    assert.deepEqual(sent, [])
    await run("use", "claude", "max-2")
    assert.deepEqual(sent, [["/api/device/account-selection", { claude: "max-2" }]])
    assert.deepEqual(readSelection(pool), { claude: "max-2" })
    await run()
    assert.deepEqual(log.slice(-2), ["claude: max-2  (signed in: max-1, max-2)", "codex: auto"])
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

test("a Codex pick needs an account the computer reported, and keeps the Claude pick", async () => {
  const { db, id, pair, sync } = await setup()
  const laptop = await pair()
  await sync(laptop.token)
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1" } })
  await assert.rejects(updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1", codex: "work" } }), /No Codex account named work/)
  await sync(laptop.token, { setup: { ...reported, codexAccounts: ["work"] } })
  await updateMachine(db, "owner", id, laptop.machineId, { accountSelection: { claude: "max-1", codex: "work" } })
  assert.deepEqual((await sync(laptop.token, { accountSelection: true, setup: { ...reported, codexAccounts: ["work"] } }) as any).accountSelection, { claude: "max-1", codex: "work" })
})

test("a Codex account gets its own home that shares the rest of ~/.codex, and a pick changes only Codex", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-accounts-"))
  const pool = join(root, "pool")
  const shared = join(root, "home", ".codex")
  try {
    mkdirSync(shared, { recursive: true })
    writeFileSync(join(shared, "config.toml"), "")
    writeFileSync(join(shared, "auth.json"), "{}")
    mkdirSync(pool)
    writeFileSync(join(pool, "codex-taken.json"), "{}")
    saveSelection(pool, { claude: "max-1" })
    const ran: [string[], string | undefined][] = []
    const log: string[] = []
    const run = (...argv: string[]) => accounts(argv, { pool, config: null, post: async () => {}, log: (line: string) => log.push(line), env: { HOME: join(root, "home") },
      run: (args: string[], env: Record<string, string>) => {
        ran.push([args, env.CODEX_HOME])
        if (args[0] === "login") writeFileSync(join(env.CODEX_HOME!, "auth.json"), "{}")
        return 0
      } })
    await assert.rejects(run("login", "codex", "taken"), /Teleproxy already has a Codex account named taken/)
    assert.equal(await run("login", "codex", "work"), 0)
    const home = join(pool, "codex", "work")
    assert.deepEqual(ran, [[["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'], home]])
    assert.equal(readlinkSync(join(home, "config.toml")), join(shared, "config.toml"))
    assert.equal(lstatSync(join(home, "sessions")).isSymbolicLink(), true)
    assert.equal(lstatSync(join(home, "auth.json")).isSymbolicLink(), false)
    assert.equal(statSync(join(pool, "codex", "launch.mjs")).mode & 0o777, 0o700)
    await run("use", "codex", "work")
    assert.deepEqual(readSelection(pool), { claude: "max-1", codex: "work" })
    await run("use", "codex", "auto")
    assert.deepEqual(readSelection(pool), { claude: "max-1" })
    await run("logout", "codex", "work")
    assert.deepEqual(ran.at(-1), [["logout"], home])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the Codex launcher sends a fixed account straight to ChatGPT, and leaves Auto alone", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-launch-"))
  const pool = join(root, "pool")
  const shared = join(root, ".codex")
  const env = { HOME: root, CODEX_HOME: shared, OPENAI_BASE_URL: "http://127.0.0.1:8318/v1" }
  try {
    mkdirSync(shared, { recursive: true })
    writeFileSync(join(shared, "config.toml"), 'profile = "proxy"\nopenai_base_url = "http://127.0.0.1:8318/v1"\n[profiles.proxy]\nmodel_provider = "teleproxy"\n')
    mkdirSync(pool)
    assert.deepEqual(codexCommand(pool, ["app-server"], env), { args: ["app-server"], env })
    saveSelection(pool, { codex: "work" })
    assert.throws(() => codexCommand(pool, [], env), /isn't signed in here/)
    mkdirSync(join(pool, "codex", "work"), { recursive: true })
    writeFileSync(join(pool, "codex", "work", "auth.json"), "{}")
    const { args, env: launched } = codexCommand(pool, ["-p", "fast", "app-server"], env)
    const home = join(pool, "codex", "work")
    assert.equal(launched.CODEX_HOME, home)
    assert.equal("OPENAI_BASE_URL" in launched, false)
    const overrides = args.filter((_: string, i: number) => args[i - 1] === "-c")
    assert.deepEqual(overrides.slice(1), ['model_provider="openai"', 'openai_base_url="https://chatgpt.com/backend-api/codex"', 'cli_auth_credentials_store="file"',
      'profiles.fast.model_provider="openai"', 'profiles.proxy.model_provider="openai"'])
    assert.deepEqual(args.slice(-3), ["-p", "fast", "app-server"])
    assert.equal(readlinkSync(join(home, "config.toml")), join(shared, "config.toml"))
    // A Codex started from that session inherits the account's home and still finds the shared one.
    assert.equal(codexCommand(pool, [], { ...launched, CODEX_HOME: home }).env.CODEX_HOME, home)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
