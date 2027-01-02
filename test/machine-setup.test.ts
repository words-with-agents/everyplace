import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { codexBaseUrl, machineSetup, routeOf, runningBuilds } from "../cli/src/setup.mjs"
// @ts-expect-error plain JavaScript package
import { saveFallback } from "../cli/src/teleproxy.mjs"
// @ts-expect-error plain JavaScript package
import { ensureClaudeLauncher } from "../cli/src/ensure-claude-launcher.mjs"
import { setAgentAccess, agentLibrary } from "../server/utils/agent-library.ts"
import { initializeWorkspaces, saveItem } from "../server/utils/everyplace.ts"
import { SyncBody } from "../server/utils/everyplace-schemas.ts"
import { deviceServer, testDb } from "./helpers.ts"

const temp = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-setup-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test("model routes become categories", () => {
  assert.equal(routeOf(undefined), "default")
  assert.equal(routeOf(""), "default")
  assert.equal(routeOf("http://127.0.0.1:8318"), "teleproxy")
  assert.equal(routeOf("http://localhost:8318/v1"), "teleproxy")
  assert.equal(routeOf("http://[::1]:8318"), "teleproxy")
  assert.equal(routeOf("http://127.0.0.1:4000"), "local-proxy")
  assert.equal(routeOf("http://localhost"), "local-proxy")
  assert.equal(routeOf("https://proxy.example.com:8318"), "remote-proxy")
  assert.equal(routeOf("not a url"), "remote-proxy")
})

test("each Teleproxy says when it was built, and an old one says nothing", async t => {
  const home = temp(t)
  mkdirSync(join(home, ".codex"))
  const headers: Record<string, string> = { "x-teleproxy-request-id": "1", "x-teleproxy-built": "1766000000000" }
  const server = createServer((_, res) => void res.writeHead(401, headers).end())
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const codex = async () => {
    writeFileSync(join(home, ".codex", "config.toml"), `openai_base_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\n`)
    return (await runningBuilds(home, {})).codex
  }
  assert.equal(await codex(), 1766000000000)
  headers["x-teleproxy-built"] = "unknown"
  assert.equal(await codex(), undefined)
  delete headers["x-teleproxy-built"]
  assert.equal(await codex(), null)
  // Another local proxy.
  delete headers["x-teleproxy-request-id"]
  assert.equal(await codex(), undefined)
})

test("Codex routing reads model_provider and that provider's base_url only", () => {
  const toml = `# comment
model = "gpt-5"
model_provider = "teleproxy"

[model_providers.other]
base_url = "https://other.example"

[model_providers.teleproxy]
name = "Teleproxy"
base_url = 'http://127.0.0.1:8318/v1'
`
  assert.equal(codexBaseUrl(toml), "http://127.0.0.1:8318/v1")
  assert.equal(codexBaseUrl(toml.replace('model_provider = "teleproxy"', "")), undefined)
  assert.equal(codexBaseUrl('[profiles.x]\nmodel_provider = "teleproxy"\n[model_providers."teleproxy"]\nbase_url = "http://localhost:9"'), undefined)
  assert.equal(codexBaseUrl('model_provider = "lab"\n[model_providers."lab"]\nbase_url = "http://localhost:9"'), "http://localhost:9")
})

test("Codex reads the OpenAI override only for its built-in provider", () => {
  const override = 'openai_base_url = "http://127.0.0.1:8318/v1"'
  assert.equal(routeOf(codexBaseUrl(override)), "teleproxy")
  assert.equal(routeOf(codexBaseUrl(`model_provider = 'openai'\n${override}`)), "teleproxy")
  assert.equal(codexBaseUrl(`${override}\nmodel_provider = 'other'\n[model_providers.other]\nbase_url = 'https://other.example'`), "https://other.example")
  assert.equal(codexBaseUrl(`[profiles.work]\n${override}`), undefined)
})

test("setup reports defaults without config files and prefers Claude settings over the environment", (t) => {
  const home = temp(t)
  const store = join(home, "store")
  assert.deepEqual(machineSetup(store, home, {}), { skills: {}, routing: { claude: "default", codex: "default" } })
  assert.equal(machineSetup(store, home, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" }).routing.claude, "teleproxy")

  mkdirSync(join(home, ".claude", "skills", "mine"), { recursive: true })
  writeFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "local skill")
  mkdirSync(join(home, ".gemini"), { recursive: true })
  mkdirSync(join(home, ".codex"), { recursive: true })
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example" } }))
  writeFileSync(join(home, ".codex", "config.toml"), 'model_provider = "local"\n[model_providers.local]\nbase_url = "http://localhost:4000"\n')
  const setup = machineSetup(store, home, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" })
  assert.deepEqual(setup, { skills: { claude: { everyplace: 0, elsewhere: 1 } }, routing: { claude: "remote-proxy", codex: "local-proxy" } })
  assert.doesNotMatch(JSON.stringify(setup), /example|localhost|4000/)

  writeFileSync(join(home, ".claude", "settings.json"), "{ not json")
  assert.equal(machineSetup(store, home, {}).routing.claude, "default")
})

test("setup reads alternate agent config homes and omits unavailable skill folders", (t) => {
  const home = temp(t)
  const claudeHome = join(home, "claude-profile")
  const codexHome = join(home, "codex-profile")
  mkdirSync(join(claudeHome, "skills", "work"), { recursive: true })
  writeFileSync(join(claudeHome, "skills", "work", "SKILL.md"), "work skill")
  mkdirSync(codexHome)
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  writeFileSync(join(home, ".gemini", "config", "skills"), "not a directory")
  writeFileSync(join(claudeHome, "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"http://localhost:8318"}}')
  writeFileSync(join(codexHome, "config.toml"), 'openai_base_url = "https://other.example"')
  assert.deepEqual(machineSetup(join(home, "store"), home, { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome }), {
    skills: { claude: { everyplace: 0, elsewhere: 1 } }, routing: { claude: "teleproxy", codex: "remote-proxy" },
  })
})

test("setup counts actual skills and rechecks managed links", (t) => {
  const home = temp(t)
  const store = join(home, "store")
  apply({ items: [{ kind: "skill", name: "pdf-tools", body: "pdf" }], store, home })
  assert.deepEqual(machineSetup(store, home, {}).skills.claude, { everyplace: 1, elsewhere: 0 })
  const skills = join(home, ".claude", "skills")
  rmSync(join(skills, "pdf-tools"))
  mkdirSync(join(skills, "pdf-tools"))
  assert.deepEqual(machineSetup(store, home, {}).skills.claude, { everyplace: 0, elsewhere: 0 })
  writeFileSync(join(skills, "pdf-tools", "SKILL.md"), "replacement skill")
  writeFileSync(join(skills, "README.md"), "not a skill")
  assert.deepEqual(machineSetup(store, home, {}).skills.claude, { everyplace: 0, elsewhere: 1 })
})

test("setup counts skills from both Codex user roots without moving managed links", (context) => {
  const home = temp(context)
  const store = join(home, "store")
  const installerSkill = join(home, ".codex", "skills", "installed")
  mkdirSync(installerSkill, { recursive: true })
  writeFileSync(join(installerSkill, "SKILL.md"), "installer skill")
  assert.deepEqual(machineSetup(store, home, {}).skills.codex, { everyplace: 0, elsewhere: 1 })

  apply({ items: [{ kind: "skill", name: "synced", body: "synced skill" }], store, home })
  assert.deepEqual(machineSetup(store, home, {}).skills.codex, { everyplace: 1, elsewhere: 1 })
  const profile = join(home, "custom-codex")
  assert.deepEqual(machineSetup(store, home, { CODEX_HOME: profile }).skills.codex, { everyplace: 1, elsewhere: 0 })
})

test("setup counts nested Codex skills in the selected profile", (context) => {
  const home = temp(context)
  const profile = join(home, "custom-codex")
  const skill = join(profile, "skills", "team", "review")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "nested skill")
  assert.deepEqual(machineSetup(join(home, "store"), home, { CODEX_HOME: profile }).skills.codex, { everyplace: 0, elsewhere: 1 })
})

test("setup counts a Codex skill linked into both roots once, as managed", (context) => {
  const home = temp(context)
  const store = join(home, "store")
  apply({ items: [{ kind: "skill", name: "synced", body: "synced skill" }], store, home })
  const profileSkills = join(home, ".codex", "skills")
  mkdirSync(profileSkills, { recursive: true })
  symlinkSync(join(home, ".agents", "skills", "synced"), join(profileSkills, "alias"), "dir")
  assert.deepEqual(machineSetup(store, home, {}).skills.codex, { everyplace: 1, elsewhere: 0 })
})

test("setup skips bad Codex links without losing other skills", (context) => {
  const home = temp(context)
  const root = join(home, ".codex", "skills")
  const skill = join(root, "healthy")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "healthy skill")
  symlinkSync("bad", join(root, "bad"), "dir")
  symlinkSync(root, join(root, "cycle"), "dir")
  assert.deepEqual(machineSetup(join(home, "store"), home, {}).skills.codex, { everyplace: 0, elsewhere: 1 })
})

test("sync accepts only known agents, categories and capped counts", () => {
  const poll = { applied: 0, since: 0 }
  const setup = { skills: { claude: { everyplace: 3, elsewhere: 1 } }, routing: { claude: "teleproxy", codex: "default" } }
  assert.deepEqual(v.parse(SyncBody, { ...poll, setup }).setup, setup)
  const hardware = { ...setup, cores: 8, memoryTotal: 16 * 1024 ** 3 }
  assert.deepEqual(v.parse(SyncBody, { ...poll, setup: hardware }).setup, hardware)
  for (const bad of [
    { ...setup, cores: 0 },
    { ...setup, memoryTotal: -1 },
    { ...setup, routing: { claude: "http://127.0.0.1:8318", codex: "default" } },
    { ...setup, routing: { ...setup.routing, gemini: "default" } },
    { ...setup, skills: { cursor: { everyplace: 0, elsewhere: 0 } } },
    { ...setup, skills: { claude: { everyplace: 100_001, elsewhere: 0 } } },
    { ...setup, skills: { claude: { everyplace: 1, elsewhere: 0, dir: "~/.claude/skills" } } },
  ]) assert.equal(v.safeParse(SyncBody, { ...poll, setup: bad }).success, false)
})

test("a paired computer stores its latest setup for list_computers", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, { kind: "skill", name: "pdf-tools", body: "pdf" })
  await setAgentAccess(db, "u1", ws!.id, "read")
  const home = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), ANTHROPIC_BASE_URL: "http://localhost:8318", PATH: "" }
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", ws!.id)
  assert.equal(await main(["pair", "--name", "box", "--server", server.url], { env, log() {} }), 0)
  const [computer] = await agentLibrary(db, "u1").computers(ws!.id)
  assert.equal(computer!.name, "box")
  assert.equal(computer!.online, true)
  assert.equal(computer!.primary, false)
  assert.deepEqual({ skills: computer!.setup?.skills, routing: computer!.setup?.routing }, {
    skills: { claude: { everyplace: 1, elsewhere: 0 }, codex: { everyplace: 1, elsewhere: 0 } },
    routing: { claude: "teleproxy", codex: "default" },
  })
})

test("pair --name keeps the first 80 characters, as many as the server takes", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await setAgentAccess(db, "u1", ws!.id, "read")
  const home = temp(t)
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", ws!.id)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  assert.equal(await main(["pair", "--name", "b".repeat(81), "--server", server.url], { env, log() {} }), 0)
  const [computer] = await agentLibrary(db, "u1").computers(ws!.id)
  assert.equal(computer!.name, "b".repeat(80))
})

test("sync derives teleproxyService from runningBuilds pool probe without a second control.sock connection", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await setAgentAccess(db, "u1", ws!.id, "read")
  const home = temp(t)
  const pool = join(home, "pool")
  mkdirSync(join(pool, "claude", "max-1"), { recursive: true, mode: 0o700 })
  writeFileSync(join(pool, "claude", "max-1", "launch.mjs"), "")
  const sock = join(pool, "control.sock")
  let connections = 0
  const control = createServer((_, res) => {
    res.writeHead(200, { "x-teleproxy-built": "1766000000000" }).end()
  })
  control.on("connection", () => { connections++ })
  await new Promise<void>(resolve => control.listen(sock, resolve))
  t.after(() => control.close())
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), TELEPROXY_POOL_DIR: pool, PATH: "" }
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", ws!.id)
  assert.equal(await main(["pair", "--name", "box", "--server", server.url], { env, log() {} }), 0)
  assert.equal(connections, 1)
  const [computer] = await agentLibrary(db, "u1").computers(ws!.id)
  assert.equal(computer!.setup?.builds?.pool, 1766000000000)
  assert.equal(computer!.setup?.teleproxyService, true)
})

test("saveFallback skips rewrites within 5 minutes for identical rules and rewrites on change, expiry, mode drift, or symlink", (t) => {
  const pool = temp(t)
  const file = join(pool, "claude-fallback.json")
  const ruleA = { appliesTo: "all", remainingPercent: 10 }
  const ruleB = { appliesTo: "cli", remainingPercent: 25 }

  saveFallback(pool, ruleA)
  const initial = lstatSync(file, { bigint: true })
  assert.equal(initial.isFile(), true)
  assert.equal(initial.mode & 0o777n, 0o600n)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ruleA)

  // Identical rule within 5 minutes skips rewrite (preserves inode and mtime).
  saveFallback(pool, ruleA)
  const afterSkip = lstatSync(file, { bigint: true })
  assert.equal(afterSkip.ino, initial.ino)
  assert.equal(afterSkip.mtimeNs, initial.mtimeNs)

  // Changed rule writes immediately.
  saveFallback(pool, ruleB)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ruleB)

  // File older than 5 minutes is refreshed even with identical content.
  const stale = new Date(Date.now() - 6 * 60_000)
  utimesSync(file, stale, stale)
  const beforeRefresh = lstatSync(file, { bigint: true })
  saveFallback(pool, ruleB)
  const afterRefresh = lstatSync(file, { bigint: true })
  assert.ok(afterRefresh.mtimeNs > beforeRefresh.mtimeNs, "stale fallback file should be rewritten")

  // Mode drift and symlink replacement are both repaired.
  chmodSync(file, 0o644)
  saveFallback(pool, ruleB)
  assert.equal(lstatSync(file).mode & 0o777, 0o600)

  const decoy = join(pool, "decoy.json")
  writeFileSync(decoy, JSON.stringify(ruleB), { mode: 0o600 })
  rmSync(file)
  symlinkSync(decoy, file)
  saveFallback(pool, ruleB)
  assert.equal(lstatSync(file).isFile(), true)
  assert.equal(lstatSync(file).mode & 0o777, 0o600)

  // Null removes the fallback file.
  saveFallback(pool, null)
  assert.equal(existsSync(file), false)
})

test("ensureClaudeLauncher stat-caches settled auto.mjs and repairs immediate overwrites, mode changes, symlinks, and deletions", async (t) => {
  const pool = temp(t)
  chmodSync(pool, 0o700)
  const autoPath = join(pool, "claude", "auto.mjs")

  ensureClaudeLauncher(pool)
  const expected = readFileSync(autoPath)
  assert.equal(lstatSync(autoPath).mode & 0o777, 0o700)

  // Immediate same-size overwrite inside the racy-mtime window must still be detected and repaired.
  const corrupted = Buffer.from(expected)
  corrupted[0] = corrupted[0] === 0x23 ? 0x2f : 0x23
  writeFileSync(autoPath, corrupted)
  assert.equal(readFileSync(autoPath).equals(expected), false)
  ensureClaudeLauncher(pool)
  assert.equal(readFileSync(autoPath).equals(expected), true)

  // Wait past RACY_MS, warm the stat cache, and verify repeated calls do not rewrite auto.mjs.
  await new Promise(resolve => setTimeout(resolve, 35))
  ensureClaudeLauncher(pool)
  const warm = lstatSync(autoPath, { bigint: true })
  ensureClaudeLauncher(pool)
  ensureClaudeLauncher(pool)
  const afterRepeat = lstatSync(autoPath, { bigint: true })
  assert.equal(afterRepeat.ino, warm.ino)
  assert.equal(afterRepeat.mtimeNs, warm.mtimeNs)

  // Post-warmup overwrite is detected and repaired.
  writeFileSync(autoPath, corrupted)
  ensureClaudeLauncher(pool)
  assert.equal(readFileSync(autoPath).equals(expected), true)

  // Mode change invalidates cache and restores 0o700.
  await new Promise(resolve => setTimeout(resolve, 35))
  ensureClaudeLauncher(pool)
  chmodSync(autoPath, 0o644)
  ensureClaudeLauncher(pool)
  assert.equal(lstatSync(autoPath).mode & 0o777, 0o700)

  // Symlink replacement is repaired back to a regular 0o700 file.
  const decoy = join(pool, "decoy.mjs")
  writeFileSync(decoy, expected, { mode: 0o700 })
  rmSync(autoPath)
  symlinkSync(decoy, autoPath)
  ensureClaudeLauncher(pool)
  assert.equal(lstatSync(autoPath).isFile(), true)
  assert.equal(lstatSync(autoPath).mode & 0o777, 0o700)

  // Deletion recreates auto.mjs cleanly.
  rmSync(autoPath)
  ensureClaudeLauncher(pool)
  assert.equal(lstatSync(autoPath).isFile(), true)
  assert.equal(readFileSync(autoPath).equals(expected), true)
})
