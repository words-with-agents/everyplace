import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { main, paths } from "../cli/src/main.mjs"
import { syncMemory } from "../cli/src/memory.mjs"
import { withStoreLock } from "../cli/src/sync-revision.mjs"

function computer(t, files) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-memory-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), HOME: home, PATH: "" }
  const where = paths(env)
  const write = (file, text) => {
    mkdirSync(dirname(join(home, file)), { recursive: true })
    writeFileSync(join(home, file), text)
  }
  write("data/.keep", "")
  writeFileSync(where.config, JSON.stringify({ server: "https://example.test", token: "m".repeat(40), workspaceId: "ws_test", workspaceName: "Test", machineId: "mc_test" }))
  for (const [file, text] of Object.entries(files)) write(file, text)
  let reply = {}
  t.mock.method(globalThis, "fetch", async url => Response.json(String(url).endsWith("/unpair") ? { ok: true } : { revision: 1, items: [], ...(Array.isArray(reply) ? reply.shift() : reply) }))
  const lines = []
  const run = command => main([command], { env, log: line => lines.push(line), minIntervalMs: 20 })
  return {
    home, where, write, lines, run,
    sync: answer => { reply = answer; return run("sync") },
    read: () => Object.fromEntries(Object.keys(files).map(file => [file, readFileSync(join(home, file), "utf8")])),
    receipt: join(where.data, "agent-memory.json"),
  }
}

const off = { agentMemory: false }
const account = name => `.local/share/everyplace/accounts/claude/${name}/settings.json`
const mixed = {
  ".codex/config.toml": "[features]\nmemories = true # mine\n\n[memories]\nuse_memories = true\n",
  ".claude/settings.json": '{\n  "theme": "dark"\n}\n',
  [account("on")]: '{\n  "autoMemoryEnabled": true\n}\n',
  [account("off")]: '{\n  "autoMemoryEnabled": false\n}\n',
}
const claude = text => JSON.parse(text).autoMemoryEnabled

test("the switch turns memory off on a computer and gives back what each file said", async t => {
  const pc = computer(t, mixed)
  assert.equal(await pc.sync({}), 0)
  assert.deepEqual(pc.read(), mixed)
  assert.ok(!existsSync(pc.receipt))

  for (let times = 0; times < 2; times++) {
    assert.equal(await pc.sync(off), 0)
    const { ".codex/config.toml": codex, ...rest } = pc.read()
    assert.equal(codex, mixed[".codex/config.toml"].replace("memories = true", "memories = false"))
    assert.deepEqual(Object.values(rest).map(claude), [false, false, false])
  }

  assert.equal(await pc.sync({}), 0)
  assert.deepEqual(pc.read(), mixed)
  assert.ok(!existsSync(pc.receipt))
})

test("unpairing gives each file its own memory setting back", async t => {
  const pc = computer(t, mixed)
  await pc.sync(off)
  assert.notDeepEqual(pc.read(), mixed)
  assert.equal(await pc.run("unpair"), 0)
  assert.deepEqual(pc.read(), mixed)
})

test("unpair stays unfinished until every file has its memory setting back", async t => {
  const pc = computer(t, mixed)
  await pc.sync(off)
  const turnedOff = pc.read()[".codex/config.toml"]
  pc.write(".codex/config.toml", "features = [\n")
  await assert.rejects(pc.run("unpair"), /give agent memory back[\s\S]*run unpair again[\s\S]*config\.toml/)
  assert.ok(existsSync(pc.where.config))
  pc.write(".codex/config.toml", turnedOff)
  assert.equal(await pc.run("unpair"), 0)
  assert.deepEqual(pc.read(), mixed)
  assert.ok(!existsSync(pc.where.config))
})

test("a sync waits for another process and leaves memory alone when that one unpaired", async t => {
  const pc = computer(t, mixed)
  let syncing
  await withStoreLock(pc.where.data, async () => {
    syncing = pc.sync(off)
    await sleep(1000)
    assert.deepEqual(pc.read(), mixed)
    rmSync(pc.where.config)
  })
  assert.equal(await syncing, 1)
  assert.deepEqual(pc.read(), mixed)
  assert.ok(!existsSync(pc.receipt))
})

test("every spelling of the Codex switch follows, and a config without it is left alone", async t => {
  for (const [before, after] of [
    ["features = { memories = true, apps = false }\n", "features = { memories = false, apps = false }\n"],
    ["features.memories = true\n", "features.memories = false\n"],
    ['["features"]\n"memories" = true\n', '["features"]\n"memories" = false\n'],
    ["# memories = true\n[other]\nmemories = true\n[features]\nmemories=true\n", "# memories = true\n[other]\nmemories = true\n[features]\nmemories=false\n"],
    ["features.apps = false\n", "features.apps = false\n"],
    ["", ""],
  ]) {
    const pc = computer(t, { ".codex/config.toml": before })
    await pc.sync(off)
    assert.equal(pc.read()[".codex/config.toml"], after)
    assert.ok(!existsSync(join(pc.home, ".claude")))
    await pc.sync({})
    assert.equal(pc.read()[".codex/config.toml"], before)
    t.mock.restoreAll()
  }
})

test("a file that cannot be read does not stop the others or the sync", async t => {
  const pc = computer(t, { ".codex/config.toml": "features = [\n", ".claude/settings.json": "{}", [account("gone")]: "{}" })
  assert.equal(await pc.sync(off), 0)
  assert.equal(claude(pc.read()[".claude/settings.json"]), false)
  assert.match(pc.lines.join("\n"), /Couldn't change agent memory[\s\S]*config\.toml/)
  // A value set by hand and a removed account are not put back.
  pc.write(".claude/settings.json", '{"autoMemoryEnabled":true}')
  rmSync(join(pc.home, dirname(account("gone"))), { recursive: true })
  await pc.sync({})
  assert.equal(readFileSync(join(pc.home, ".claude/settings.json"), "utf8"), '{"autoMemoryEnabled":true}')
  assert.ok(!existsSync(join(pc.home, dirname(account("gone")))))
  assert.ok(!existsSync(pc.receipt))
})

test("a memory answer that is not a boolean is refused", async t => {
  const pc = computer(t, mixed)
  await assert.rejects(pc.sync({ agentMemory: "off" }), /does not read/)
  assert.deepEqual(pc.read(), mixed)
})

test("an account without settings follows the switch and keeps later launcher edits", async t => {
  const pc = computer(t, {})
  const file = account("new")
  const path = join(pc.home, file)
  mkdirSync(dirname(path), { recursive: true })
  pc.write(".local/share/everyplace/accounts/claude/new/launch.mjs", "")
  mkdirSync(dirname(join(pc.home, account("unused"))))
  await pc.sync(off)
  assert.equal(claude(readFileSync(path, "utf8")), false)
  assert.ok(!existsSync(join(pc.home, account("unused"))))
  pc.write(file, '{"autoMemoryEnabled":false,"hooks":{}}')
  await pc.sync({})
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { hooks: {} })
})

test("a change in the confirmation takes effect before sync returns", async t => {
  const pc = computer(t, mixed)
  await pc.sync([{}, off])
  assert.equal(claude(pc.read()[".claude/settings.json"]), false)
  await pc.sync([off, {}])
  assert.deepEqual(pc.read(), mixed)
})

test("installing the first skill disables memory in the newly created Claude home", async t => {
  const pc = computer(t, {})
  const skill = { id: "pdf", kind: "skill", name: "pdf", body: "Read PDFs", source: "", version: 1, updatedAt: 0 }
  await assert.rejects(pc.sync([{ ...off, items: [skill] }, { agentMemory: "invalid" }]), /does not read/)
  assert.ok(existsSync(join(pc.home, ".claude/skills/pdf")))
  assert.equal(claude(readFileSync(join(pc.home, ".claude/settings.json"), "utf8")), false)
})

test("an unreadable launcher pool does not prevent primary Claude edits", async t => {
  const pc = computer(t, { ".claude/settings.json": "{}", ".local/share/everyplace/accounts/claude": "invalid" })
  assert.equal(await pc.sync(off), 0)
  assert.equal(claude(pc.read()[".claude/settings.json"]), false)
  assert.match(pc.lines.join("\n"), /Couldn.t change agent memory/)
})

test("a damaged receipt does not stop the sync, and unpair names it", async t => {
  const pc = computer(t, mixed)
  await pc.sync(off)
  for (const text of ["", "null", "[]"]) {
    writeFileSync(pc.receipt, text)
    assert.equal(await pc.sync(off), 0)
    assert.equal(await pc.sync({}), 0)
    assert.equal(readFileSync(pc.receipt, "utf8"), text)
  }
  assert.match(pc.lines.join("\n"), /Couldn't change agent memory[\s\S]*agent-memory\.json/)
  await assert.rejects(pc.run("unpair"), /agent-memory\.json/)
})

test("a receipt that cannot be written is a problem to report, and no file changes without it", { skip: process.getuid?.() === 0 }, async t => {
  const pc = computer(t, { ".codex/config.toml": mixed[".codex/config.toml"] })
  await pc.sync(off)
  pc.write(".claude/settings.json", mixed[".claude/settings.json"])
  chmodSync(pc.where.data, 0o555)
  try {
    assert.match(syncMemory(pc.where, false).join("\n"), /EACCES/)
    assert.equal(readFileSync(join(pc.home, ".claude/settings.json"), "utf8"), mixed[".claude/settings.json"])
    assert.match(syncMemory(pc.where, true).join("\n"), /agent-memory\.json: EACCES/)
  } finally {
    chmodSync(pc.where.data, 0o755)
  }
  assert.deepEqual(syncMemory(pc.where, true), [])
  assert.deepEqual(pc.read(), { ".codex/config.toml": mixed[".codex/config.toml"] })
  assert.equal(existsSync(pc.receipt), false)
})

test("a file out of reach keeps its place in the receipt", { skip: process.getuid?.() === 0 }, async t => {
  const pc = computer(t, mixed)
  await pc.sync(off)
  const folder = join(pc.home, ".claude")
  chmodSync(folder, 0)
  try {
    await assert.rejects(pc.run("unpair"), /give agent memory back[\s\S]*settings\.json/)
  } finally {
    chmodSync(folder, 0o755)
  }
  assert.equal(await pc.run("unpair"), 0)
  assert.deepEqual(pc.read(), mixed)
})

test("a file that could not be changed is not given back later", async t => {
  const pc = computer(t, { ".claude/settings.json": '{"autoMemoryEnabled":true,"autoMemoryEnabled":true}' })
  await pc.sync(off)
  assert.match(pc.lines.join("\n"), /settings\.json/)
  assert.ok(!existsSync(pc.receipt))
})

test("a file that is already off is not locked again, and keeps its permissions", async t => {
  const pc = computer(t, mixed)
  const files = [".codex/config.toml", ".claude/settings.json"].map(file => join(pc.home, file))
  for (const file of files) chmodSync(file, 0o640)
  await pc.sync(off)
  for (const file of files) mkdirSync(`${file}.lock`)
  await pc.sync(off)
  assert.doesNotMatch(pc.lines.join("\n"), /locked/)
  if (process.platform !== "win32") assert.deepEqual(files.map(file => statSync(file).mode & 0o777), [0o640, 0o640])
})
