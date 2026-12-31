import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { test, type TestContext } from "node:test"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { apply, detach } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { AGENTS, agentFiles, locations, managedBlocks, writeGlobalInstructions } from "../cli/src/agent-files.mjs"
// @ts-expect-error plain JavaScript package
import { antigravityFile } from "../cli/src/antigravity.mjs"
// @ts-expect-error plain JavaScript package
import { codexHome } from "../cli/src/connection-commands.mjs"
import { agentIds } from "../shared/agents.ts"
import { AgentFilesBody } from "../server/utils/everyplace-schemas.ts"

const instruction = (body: string, disabledAgents?: string[]) => ({ kind: "instruction", name: "AGENTS.md", body, ...(disabledAgents && { disabledAgents }) })

/** A home with Claude Code and Codex set up, and no other agent. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "agent-files-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, ".claude"))
  mkdirSync(join(home, ".codex"))
  const store = join(home, ".everyplace")
  const claude = join(home, ".claude", "CLAUDE.md")
  const codex = join(home, ".codex", "AGENTS.md")
  const sync = (body: string, disabledAgents?: string[]) => apply({ home, store, items: body ? [instruction(body, disabledAgents)] : [] })
  return { home, store, claude, codex, sync }
}

test("the CLI knows the same agents as the app", () => {
  assert.deepEqual(Object.keys(AGENTS), agentIds)
})

test("apply writes the workspace instructions into each installed agent's global file and keeps the user's text", (t) => {
  const { home, claude, codex, sync } = setup(t)
  writeFileSync(claude, "# Mine\n\nAlways answer in Spanish.\n")

  const first = sync("Run tests with fj.")
  assert.deepEqual(first.conflicts, [])
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n\nAlways answer in Spanish.\n\n<!-- everyplace:begin (edit in Everyplace; text outside this block is yours) separator=1 -->\nRun tests with fj.\n<!-- everyplace:end -->\n")
  assert.match(readFileSync(codex, "utf8"), /^<!-- everyplace:begin[^\n]*-->\nRun tests with fj\.\n<!-- everyplace:end -->\n$/)
  assert.equal(existsSync(join(home, ".gemini")), false, "an agent that isn't installed gets no folder")

  writeFileSync(claude, readFileSync(claude, "utf8") + "\nA line I added after the block.\n")
  sync("Run tests with fj --light.")
  assert.match(readFileSync(claude, "utf8"), /Spanish\.\n\n<!-- everyplace:begin[^\n]*-->\nRun tests with fj --light\.\n<!-- everyplace:end -->\n\nA line I added/)

  sync("")
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n\nAlways answer in Spanish.\n\nA line I added after the block.\n")
  assert.equal(existsSync(codex), false, "a file that held only the block goes with it")
})

test("the user's text around the block keeps its bytes in any encoding", (t) => {
  const { claude, sync } = setup(t)
  const mine = Buffer.from("Responde en espa\u00f1ol.\n", "latin1")
  writeFileSync(claude, mine)

  sync("Usa ma\u00f1ana \u2705.")
  const synced = readFileSync(claude)
  assert.deepEqual(synced.subarray(0, mine.length), mine)
  assert.match(synced.toString(), /\nUsa ma\u00f1ana \u2705\.\n<!-- everyplace:end/)
  assert.deepEqual(sync("Usa ma\u00f1ana \u2705.").held, [])

  sync("")
  assert.deepEqual(readFileSync(claude), mine)
})

test("an agent turned off for this computer loses the block, and gets it back when turned on", (t) => {
  const { claude, codex, sync } = setup(t)
  sync("One.")
  sync("One.", ["claude"])
  assert.equal(existsSync(claude), false)
  assert.match(readFileSync(codex, "utf8"), /One\./)
  sync("One.")
  assert.match(readFileSync(claude, "utf8"), /One\./)
})

test("a symlinked file and an edited block are left alone without making the sync a conflict", (t) => {
  const { home, store, claude, codex, sync } = setup(t)
  sync("One.")
  writeFileSync(codex, readFileSync(codex, "utf8").replace("One.", "One, my way."))
  const elsewhere = join(home, "dotfiles-CLAUDE.md")
  writeFileSync(elsewhere, "Mine.\n")
  rmSync(claude)
  symlinkSync(elsewhere, claude)

  const report = sync("Two.")
  assert.deepEqual([report.kept, report.conflicts], [[], []], "nothing here makes the sync a conflict")
  assert.deepEqual(report.held.map((entry: { path: string }) => entry.path).sort(), [claude, codex].sort())
  assert.match(readFileSync(codex, "utf8"), /One, my way\./)
  assert.equal(readFileSync(elsewhere, "utf8"), "Mine.\n")

  const reported = agentFiles({ home, env: {}, managed: managedBlocks(store) })
  assert.deepEqual(reported.map((entry: { instructions: { held?: string } }) => entry.instructions.held), ["edited", "symlink"])
  parse(AgentFilesBody, JSON.parse(JSON.stringify(reported)))
})

test("a sync from a session whose config folder links to the usual file updates that file and keeps its record", (t) => {
  const { home, store, claude, sync } = setup(t)
  sync("One.")
  const account = join(home, "accounts", "claude", "one")
  mkdirSync(account, { recursive: true })
  symlinkSync(claude, join(account, "CLAUDE.md"))
  const inSession = (body: string) => apply({ home, store, env: { CLAUDE_CONFIG_DIR: account }, items: [instruction(body)] })

  const report = inSession("Two.")
  assert.deepEqual(report.held, [])
  assert.match(readFileSync(claude, "utf8"), /Two\./)
  assert.deepEqual(agentFiles({ home, env: { CLAUDE_CONFIG_DIR: account }, managed: managedBlocks(store) })
    .map((entry: { agent: string, instructions: { path: string, held?: string } }) => [entry.agent, entry.instructions.path, entry.instructions.held]), [["codex", "~/.codex/AGENTS.md", undefined], ["claude", "~/.claude/CLAUDE.md", undefined]])

  // A folder of its own is a different file. The usual one is not visited, and is still Everyplace's afterwards.
  const apart = join(home, "apart")
  mkdirSync(apart)
  apply({ home, store, env: { CLAUDE_CONFIG_DIR: apart }, items: [instruction("Three.")] })
  assert.match(readFileSync(join(apart, "CLAUDE.md"), "utf8"), /Three\./)
  assert.match(readFileSync(claude, "utf8"), /Two\./)
  assert.deepEqual(sync("Four.").held, [])
  assert.match(readFileSync(claude, "utf8"), /Four\./)

  // A block the user changed is still theirs.
  writeFileSync(claude, readFileSync(claude, "utf8").replace("Four.", "Four, my way."))
  assert.deepEqual(inSession("Five.").held.map((entry: { path: string }) => entry.path), [claude])
  assert.match(readFileSync(claude, "utf8"), /Four, my way\./)
  detach(store)
  assert.equal(existsSync(join(apart, "CLAUDE.md")), false)
  assert.match(readFileSync(claude, "utf8"), /Four, my way\./)
})

test("detach skips an old config directory replaced by a file", (t) => {
  const { home, store, claude, sync } = setup(t)
  sync("One.")
  const folder = join(home, ".codex")
  rmSync(folder, { recursive: true })
  writeFileSync(folder, "Mine.")
  detach(store)
  assert.equal(readFileSync(folder, "utf8"), "Mine.")
  assert.equal(existsSync(claude), false)
})

test("a config folder that can't be read is reported and doesn't stop the other agents", (t) => {
  const { home, store, claude, codex, sync } = setup(t)
  sync("One.")
  const broken = join(home, "not-a-folder")
  writeFileSync(broken, "")
  const report = { held: [], written: [], removed: [] } as { held: { path: string, note: string }[], written: string[], removed: string[] }
  const previous = managedBlocks(store)
  const next = writeGlobalInstructions({ texts: { claude: "Two.", codex: "Two." }, home, env: { CLAUDE_CONFIG_DIR: broken }, previous, report })
  assert.deepEqual(report.held, [{ path: join(broken, "CLAUDE.md"), note: "couldn't update it (ENOTDIR)" }])
  assert.match(readFileSync(codex, "utf8"), /Two\./)
  assert.equal(next[claude], previous[claude])
})

test("a block the user deleted stays out on that computer until the agent is turned off and on", (t) => {
  const { home, store, claude, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("One.")
  writeFileSync(claude, "# Mine\n")

  const report = sync("Two.")
  assert.deepEqual([report.kept, report.conflicts], [[], []])
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n")
  assert.equal(agentFiles({ home, env: {}, managed: managedBlocks(store) })[1].instructions.held, "removed")
  sync("Three.")
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n", "it stays out on later syncs")

  sync("Three.", ["claude"])
  sync("Three.")
  assert.match(readFileSync(claude, "utf8"), /Three\./)
})

test("unpairing removes the blocks Everyplace wrote, and pairing again adopts an identical block", (t) => {
  const { store, claude, codex, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("One.")
  writeFileSync(codex, readFileSync(codex, "utf8").replace("One.", "One, my way."))

  detach(store)
  assert.equal(readFileSync(claude, "utf8").trim(), "# Mine")
  assert.match(readFileSync(codex, "utf8"), /One, my way\./, "an edited block stays")

  rmSync(store, { recursive: true })
  writeFileSync(claude, "# Mine\n\n<!-- everyplace:begin (edit in Everyplace; text outside this block is yours) -->\nTwo.\n<!-- everyplace:end -->\n")
  const report = sync("Two.")
  assert.deepEqual(report.held.map((entry: { path: string }) => entry.path), [codex])
  assert.equal(readFileSync(claude, "utf8").match(/Two\./g)?.length, 1, "the block isn't added twice")
  assert.ok(managedBlocks(store)[claude], "the identical block is Everyplace's again")
})

test("an agent whose files can't be read or written doesn't stop the others", { skip: process.getuid?.() === 0 }, (t) => {
  const { home, claude, codex, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  chmodSync(join(home, ".claude"), 0o500)
  chmodSync(claude, 0o400)

  const report = sync("One.")
  assert.deepEqual([report.kept, report.conflicts], [[], []])
  assert.match(report.held[0].note, /EACCES/)
  assert.match(readFileSync(codex, "utf8"), /One\./)

  const memory = join(home, ".codex", "memories")
  mkdirSync(memory)
  chmodSync(memory, 0o000)
  const reported = agentFiles({ home, env: {} })
  chmodSync(memory, 0o700)
  chmodSync(join(home, ".claude"), 0o700)
  assert.deepEqual(reported.map((entry: { agent: string; error?: string }) => [entry.agent, entry.error]), [["codex", "EACCES"], ["claude", undefined]])
  parse(AgentFilesBody, JSON.parse(JSON.stringify(reported)))
})

test("removing one cached memory folder keeps the other projects and instructions in the report", (t) => {
  const { home, claude } = setup(t)
  writeFileSync(claude, "Keep this.")
  const projects = join(home, ".claude", "projects")
  const added = join(projects, "three")
  mkdirSync(added, { recursive: true })
  for (const project of ["one", "two"]) {
    const dir = join(projects, project, "memory")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "MEMORY.md"), project)
  }
  // Let the projects directory qualify for caching without waiting for the filesystem clock.
  const settled = performance.now() + 1000
  t.mock.method(performance, "now", () => settled)
  const report = () => agentFiles({ home, env: {}, share: true })[1]
  assert.equal(report().memory.folders, 2)
  rmSync(join(projects, "one", "memory"), { recursive: true })
  const entry = report()
  assert.equal(entry.error, undefined)
  assert.equal(entry.instructions.text, "Keep this.")
  assert.deepEqual([entry.memory.folders, entry.memory.files, entry.memory.bytes], [1, 1, 3])
  assert.deepEqual(entry.memory.indexes, [{ project: "two", file: "MEMORY.md", text: "two", truncated: undefined }])
  mkdirSync(join(added, "memory"))
  assert.equal(report().memory.folders, 2)
})

test("a memory folder that cannot be opened keeps the other projects and instructions in the report", { skip: process.getuid?.() === 0 && "root reads every file" }, (t) => {
  const { home, claude } = setup(t)
  writeFileSync(claude, "Keep this.")
  const memory = (project: string) => join(home, ".claude", "projects", project, "memory")
  for (const project of ["one", "two"]) {
    mkdirSync(memory(project), { recursive: true })
    writeFileSync(join(memory(project), "MEMORY.md"), project)
  }
  const parent = join(memory("one"), "..")
  chmodSync(parent, 0o000)
  const locked = agentFiles({ home, env: {}, share: true })[1]
  chmodSync(parent, 0o700)
  assert.equal(locked.error, "1 memory folder skipped: EACCES")
  assert.equal(locked.memory.files, 1)
  chmodSync(memory("one"), 0o000)
  const entry = agentFiles({ home, env: {}, share: true })[1]
  chmodSync(memory("one"), 0o700)
  chmodSync(join(memory("one"), "MEMORY.md"), 0o000)
  const partial = agentFiles({ home, env: {}, share: true })[1]
  assert.equal(partial.error, "1 memory index skipped: EACCES")
  assert.equal(partial.instructions.text, "Keep this.")
  assert.deepEqual(partial.memory.indexes.map((index: { text: string }) => index.text), ["two"])
  assert.equal(entry.error, "1 memory folder skipped: EACCES")
  assert.equal(entry.instructions.text, "Keep this.")
  assert.deepEqual([entry.memory.folders, entry.memory.files], [1, 1])
})

test("agentFiles reports sizes by default and text only when shared, without secrets", (t) => {
  const { home, store, claude, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("Run tests with fj.")
  const memory = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-") + "-app", "memory")
  mkdirSync(memory, { recursive: true })
  writeFileSync(join(memory, "MEMORY.md"), "- [Deploys](deploys.md)\n")
  writeFileSync(join(memory, "deploys.md"), "Deploy with token ghp_" + "a".repeat(36) + "\n")

  const metadata = agentFiles({ home, env: {}, managed: managedBlocks(store) })
  assert.deepEqual(metadata.map((entry: { agent: string }) => entry.agent), ["codex", "claude"])
  const [codexEntry, claudeCode] = metadata
  assert.deepEqual(claudeCode.instructions, { path: "~/.claude/CLAUDE.md", exists: true, bytes: readFileSync(claude).length, lines: 5, everyplace: true })
  assert.deepEqual(claudeCode.memory, { path: "~/.claude/projects/*/memory", inInstructions: undefined, folders: 1, files: 2, bytes: claudeCode.memory.bytes })
  assert.equal(codexEntry.memory.folders, 0)
  assert.doesNotMatch(JSON.stringify(metadata), /Mine|app|Deploys/)
  parse(AgentFilesBody, JSON.parse(JSON.stringify(metadata)))

  const shared = agentFiles({ home, env: {}, share: true })
  assert.equal(shared[1].instructions.text, readFileSync(claude, "utf8"))
  assert.deepEqual(shared[1].memory.indexes, [{ project: "~/app", file: "MEMORY.md", text: "- [Deploys](deploys.md)\n", truncated: undefined }])

  writeFileSync(claude, "export GITHUB_TOKEN=ghp_" + "b".repeat(36) + "\n")
  const withheld = agentFiles({ home, env: {}, share: true })[1].instructions
  assert.equal(withheld.withheld, true)
  assert.equal(withheld.text, undefined)
  parse(AgentFilesBody, JSON.parse(JSON.stringify(agentFiles({ home, env: {}, share: true }))))
})

test("the per-file limit never turns a sensitive memory index into shareable text", (t) => {
  const { home } = setup(t)
  const dir = join(home, ".claude", "projects", "app", "memory")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "MEMORY.md"), "a".repeat(25 * 1024) + "\npassword=example-only")
  const [index] = agentFiles({ home, env: {}, share: true })[1].memory.indexes
  assert.equal(index.withheld, true)
  assert.equal(index.text, undefined)
})

test("the remaining report budget cannot expose part of a withheld instruction file", (t) => {
  const { home, claude, codex } = setup(t)
  for (const file of [claude, codex]) writeFileSync(file, "a".repeat(25 * 1024))
  for (const name of ["one", "two"]) {
    const dir = join(home, ".claude", "projects", name, "memory")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "MEMORY.md"), "b".repeat(24 * 1024))
  }
  mkdirSync(join(home, ".gemini"))
  writeFileSync(join(home, ".gemini", "GEMINI.md"), "c".repeat(2 * 1024) + "\npassword=example-only")
  const { instructions } = agentFiles({ home, env: {}, share: true })[2]
  assert.equal(instructions.withheld, true)
  assert.equal(instructions.text, undefined)
})

test("a shared report stops adding text at 100 KB", (t) => {
  const { home, claude, codex } = setup(t)
  writeFileSync(claude, "a".repeat(30 * 1024))
  writeFileSync(codex, "b".repeat(30 * 1024))
  for (const name of ["one", "two", "three", "four"]) {
    const dir = join(home, ".claude", "projects", name, "memory")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "MEMORY.md"), "c".repeat(20 * 1024))
  }
  const report = agentFiles({ home, env: {}, share: true })
  const texts = JSON.stringify(report).match(/[abc]{100,}/g)!.join("")
  assert.equal(texts.length, 100 * 1024)
  assert.equal(report[1].memory.indexes.at(-1).text, undefined)
  parse(AgentFilesBody, JSON.parse(JSON.stringify(report)))
})

test("instructions with $ patterns replace the block as written and leave the user's text alone", (t) => {
  const { claude, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("Old.")
  writeFileSync(claude, readFileSync(claude, "utf8") + "\nMINE BELOW\n")
  const body = "echo $$ and $'\\n' and $& and $` and $'"
  sync(body)
  const text = readFileSync(claude, "utf8")
  assert.equal(text.split("everyplace:begin").length, 2, "one block")
  assert.ok(text.includes(`-->\n${body}\n<!-- everyplace:end -->\n\nMINE BELOW\n`))
  assert.deepEqual(sync(body).conflicts, [])
})

test("an edited instruction separator marker stays user-owned", (t) => {
  const { claude, store, sync } = setup(t)
  writeFileSync(claude, "# Mine\n\n")
  sync("One.")
  const edited = readFileSync(claude, "utf8").replace("separator=0", "separator=2")
  writeFileSync(claude, edited)
  const report = sync("One.")
  assert.equal(report.held[0]?.path, claude)
  detach(store)
  assert.equal(readFileSync(claude, "utf8"), edited)
})

test("antigravityFile and codexHome delegate to whohosts/paths via locations", () => {
  const home = "/tmp/example-home"
  assert.equal(antigravityFile(home), locations("antigravity", home).mcp.files[0])
  assert.equal(codexHome({ HOME: home }), locations("codex", home, {}).home)
  assert.equal(codexHome({ HOME: home, CODEX_HOME: "profiles/work" }, "/tmp/workspace"), "/tmp/workspace/profiles/work")
  assert.equal(codexHome({ HOME: home, CODEX_HOME: "" }, "/tmp/workspace"), `${home}/.codex`)
})

test("agentFiles reuses memory summary within memoryTtlMs, refreshes after expiry, and updates project dirs incrementally", (t) => {
  const { home } = setup(t)
  const projects = join(home, ".claude", "projects")
  const memOne = join(projects, "one", "memory")
  const memEmpty = join(projects, "two", "memory")
  mkdirSync(memOne, { recursive: true })
  mkdirSync(memEmpty, { recursive: true })
  mkdirSync(join(projects, "three"), { recursive: true })
  writeFileSync(join(memOne, "MEMORY.md"), "alpha")

  let nowOffset = 1000
  const baseNow = performance.now.bind(performance)
  t.mock.method(performance, "now", () => baseNow() + nowOffset)

  // Warm the memory summary and empty-dir caches.
  const first = agentFiles({ home, env: {}, memoryTtlMs: 300_000 })[1]
  assert.deepEqual([first.memory.folders, first.memory.files, first.memory.bytes], [2, 1, 5])

  const origReaddir = fs.readdirSync
  const origLstat = fs.lstatSync
  const readdirs: string[] = []
  const statProbes: string[] = []
  fs.readdirSync = function (path: fs.PathLike, ...rest: unknown[]) {
    readdirs.push(String(path))
    return (origReaddir as (...args: unknown[]) => unknown).apply(this, [path, ...rest])
  } as typeof fs.readdirSync
  fs.lstatSync = function (path: fs.PathLike, ...rest: unknown[]) {
    statProbes.push(String(path))
    return (origLstat as (...args: unknown[]) => unknown).apply(this, [path, ...rest])
  } as typeof fs.lstatSync
  syncBuiltinESMExports()
  t.after(() => {
    fs.readdirSync = origReaddir
    fs.lstatSync = origLstat
    syncBuiltinESMExports()
  })

  // Cache hit within memoryTtlMs performs zero memory readdirSync calls.
  readdirs.length = 0
  const cached = agentFiles({ home, env: {}, memoryTtlMs: 300_000 })[1]
  assert.deepEqual([cached.memory.folders, cached.memory.files, cached.memory.bytes], [2, 1, 5])
  assert.equal(readdirs.length, 0)

  // Standalone scan skips readdirSync on the unchanged empty memory dir and incrementally probes only new projects.
  const memNew = join(projects, "four", "memory")
  mkdirSync(memNew, { recursive: true })
  writeFileSync(join(memNew, "MEMORY.md"), "beta")
  nowOffset += 1000
  readdirs.length = 0
  statProbes.length = 0
  const incremental = agentFiles({ home, env: {} })[1]
  assert.deepEqual([incremental.memory.folders, incremental.memory.files, incremental.memory.bytes], [3, 2, 9])
  assert.equal(readdirs.includes(memEmpty), false, "unchanged empty memory dir skips readdirSync")
  assert.equal(statProbes.includes(join(projects, "three", "memory")), false, "known project without memory is not re-probed before TTL")
  assert.equal(statProbes.includes(memNew), true, "new project directory is probed immediately")

  // Adding a file to a previously empty memory dir invalidates the empty-dir stamp immediately.
  writeFileSync(join(memEmpty, "MEMORY.md"), "gamma")
  const filled = agentFiles({ home, env: {} })[1]
  assert.deepEqual([filled.memory.folders, filled.memory.files, filled.memory.bytes], [3, 3, 14])

  // Advancing past memoryTtlMs refreshes the cached summary in watch mode.
  nowOffset += 300_000 + 1000
  writeFileSync(join(memEmpty, "extra.md"), "123456")
  const refreshed = agentFiles({ home, env: {}, memoryTtlMs: 300_000 })[1]
  assert.deepEqual([refreshed.memory.folders, refreshed.memory.files, refreshed.memory.bytes], [3, 4, 20])
})

/** The next sync changes the agents' files and loses power before it records what it wrote. */
function powerCut(t: TestContext, store: string) {
  const rename = fs.renameSync
  const cut = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === join(store, ".everyplace-manifest.json") && !readFileSync(from, "utf8").includes("globalPending")) throw new Error("power cut")
    rename(from, to)
  })
  syncBuiltinESMExports()
  const restore = () => {
    cut.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

test("a block written just before a power cut is still Everyplace's", (t) => {
  const { store, claude, codex, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("Run tests with fj.")

  let restore = powerCut(t, store)
  assert.throws(() => sync("Run tests with fj --light."), /power cut/)
  restore()
  assert.match(readFileSync(claude, "utf8"), /fj --light\./)
  const recovered = sync("Run builds with fj.")
  assert.deepEqual(recovered.held, [])
  assert.deepEqual(recovered.kept, [])
  assert.equal(readFileSync(join(store, "instructions", "AGENTS.md"), "utf8"), "Run builds with fj.")
  assert.match(readFileSync(claude, "utf8"), /^# Mine\n\n<!-- everyplace:begin[^\n]*-->\nRun builds with fj\.\n<!-- everyplace:end -->\n$/)

  restore = powerCut(t, store)
  assert.throws(() => sync(""), /power cut/)
  restore()
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n")
  assert.deepEqual(sync("Run tests with fj.").held, [], "the block Everyplace took out is not one the person removed")
  assert.match(readFileSync(codex, "utf8"), /Run tests with fj\./)

  restore = powerCut(t, store)
  assert.throws(() => sync("Run tests with fj --light."), /power cut/)
  restore()
  detach(store)
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n")
  assert.equal(existsSync(codex), false)
})

test("a block the person edits after a power cut stays theirs", (t) => {
  const { store, claude, sync } = setup(t)
  sync("Run tests with fj.")
  const restore = powerCut(t, store)
  assert.throws(() => sync("Run tests with fj --light."), /power cut/)
  restore()
  writeFileSync(claude, readFileSync(claude, "utf8").replace("fj --light", "make"))

  assert.deepEqual(sync("Run builds with fj.").held.map((held: { path: string }) => held.path), [claude])
  assert.match(readFileSync(claude, "utf8"), /Run tests with make\./)
})

test("recovery keeps pending instructions in an inactive Claude directory", (t) => {
  const { home, store, claude, sync } = setup(t)
  sync("Original")
  const restore = powerCut(t, store)
  assert.throws(() => sync("Interrupted"), /power cut/)
  restore()

  const other = join(home, "other")
  mkdirSync(other)
  apply({ home, store, env: { CLAUDE_CONFIG_DIR: other }, items: [instruction("Elsewhere")] })
  assert.deepEqual(sync("Returned").held, [])
  assert.match(readFileSync(claude, "utf8"), /Returned/)
})

test("an edit while saving instruction ownership survives the replacement", (t) => {
  const { home, claude } = setup(t)
  writeFileSync(claude, "# Mine\n")
  const report = { held: [], written: [], removed: [] }
  writeGlobalInstructions({
    home, env: {}, texts: { claude: "New instructions" }, report,
    intend: () => writeFileSync(claude, "# Mine\nAnother note\n"),
  })
  assert.equal(report.held.length, 1)
  assert.equal(readFileSync(claude, "utf8"), "# Mine\nAnother note\n")
})

test("detach removes project instruction links created before a power cut", (t) => {
  const { home, store } = setup(t)
  const project = join(home, "project")
  mkdirSync(project)
  const restore = powerCut(t, store)
  assert.throws(() => apply({ home, store, project, items: [instruction("Original")] }), /power cut/)
  restore()
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Original")
  detach(store)
  assert.deepEqual(fs.readdirSync(project), [])
})

test("an edit to stored instructions during the checkpoint survives", (t) => {
  const { store, sync } = setup(t)
  sync("Original")
  const file = join(store, "instructions", "AGENTS.md")
  const rename = fs.renameSync
  const edit = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === join(store, ".everyplace-manifest.json") && readFileSync(from, "utf8").includes("pendingInstructions"))
      writeFileSync(file, "My changes")
    rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => sync("Replacement"), /changed during sync/)
  } finally {
    edit.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(sync("Next").kept, [file])
  assert.equal(readFileSync(file, "utf8"), "My changes")
})

test("removing a completed first install before recovery opts out", (t) => {
  const { store, claude, sync } = setup(t)
  const restore = powerCut(t, store)
  assert.throws(() => sync("Original"), /power cut/)
  restore()
  rmSync(claude)
  assert.equal(sync("Replacement").held[0].path, claude)
  assert.equal(existsSync(claude), false)
})

test("recovery writes instructions when a skill link creates the agent directory", (t) => {
  const { home, store, claude } = setup(t)
  rmSync(join(home, ".claude"), { recursive: true })
  apply({ home, store, items: [instruction("Run tests."), { kind: "skill", name: "backup", body: "Save files." }] })
  assert.equal(existsSync(join(home, ".claude", "skills", "backup")), true)
  assert.match(readFileSync(claude, "utf8"), /Run tests\./)
})

test("a failed directory flush after replacement keeps the pending block", (t) => {
  const { claude, sync } = setup(t)
  sync("Original")
  const rename = fs.renameSync
  let replaced = false
  const swap = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to)
    replaced = to === claude
  })
  const flush = fs.fsyncSync
  const fail = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (replaced) {
      replaced = false
      throw new Error("flush failed")
    }
    flush(fd)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(sync("Replacement").held[0].path, claude)
  } finally {
    swap.mock.restore()
    fail.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(sync("Next").held, [])
  assert.match(readFileSync(claude, "utf8"), /Next/)
})
