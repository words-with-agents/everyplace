import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync, rmSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { performance } from "node:perf_hooks"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, detach } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main, paths, syncOnce } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { syncSettings } from "../cli/src/settings.mjs"
// @ts-expect-error plain JavaScript package
import { attachmentDigest } from "../cli/src/sidecars.mjs"
import { executorImport, importSource } from "../app/utils/executor-import.ts"
import { deleteItem, deviceSync, getWorkspace, initializeWorkspaces, machineFromToken, removeMachine, requestDoctor, saveItem, setSkillTarget } from "../server/utils/everyplace.ts"
import { deviceServer, testDb, pairingRoutes } from "./helpers.ts"
import "./github-cases.ts"

const item = (kind: string, name: string, body: string) => ({ id: name, kind, name, body, source: "", version: 1, updatedAt: 0 })
const temp = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return { home, store: join(home, "store") }
}

const execFileAsync = promisify(execFile)

function replaceAfterReadingLink(replace: (path: string) => void, work: () => void) {
  const { readlinkSync } = fs
  fs.readlinkSync = new Proxy(readlinkSync, {
    apply(read, receiver, args) {
      const target = Reflect.apply(read, receiver, args)
      replace(String(args[0]))
      return target
    },
  })
  syncBuiltinESMExports()
  try { work() } finally {
    fs.readlinkSync = readlinkSync
    syncBuiltinESMExports()
  }
}

describe("cli", { concurrency: 6 }, () => {
test("the command hides only the node:sqlite experimental warning that Node.js 22 prints", async (t) => {
  const { home } = temp(t)
  const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") }
  const stderr = async (args: string[]) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let err = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", chunk => { err += chunk })
    const [status] = await once(child, "close")
    assert.equal(status, 0, err)
    return err
  }
  const emit = (feature: string) => `process.emitWarning("${feature} is an experimental feature and might change at any time", "ExperimentalWarning")`
  const filter = new URL("../cli/src/sqlite-warning.mjs", import.meta.url).href
  const output = await stderr(["--input-type=module", "-e", `import ${JSON.stringify(filter)}; ${emit("SQLite")}; ${emit("Other")}`])
  assert.doesNotMatch(output, /SQLite/)
  assert.match(output, /ExperimentalWarning: Other is an experimental feature/)
  // Reads actions.db through node:sqlite, which warns on Node.js 22.
  assert.equal(await stderr([fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url)), "actions", "--json"]), "")
})

test("the package and both help screens advertise everyplace, including skills", async (t) => {
  const { home } = temp(t)
  const root = new URL("../cli/", import.meta.url)
  const { name, bin } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
  assert.equal(name, "everyplace")
  assert.deepEqual(Object.keys(bin), ["everyplace"])
  const entry = fileURLToPath(new URL(bin.everyplace, root))
  const help = async (...args: string[]) => (await execFileAsync(process.execPath, [entry, ...args, "--help"], {
    encoding: "utf8", env: { HOME: home, EVERYPLACE_POOL_KEY_FILE: "unused" },
  })).stdout
  const [commands, skills] = await Promise.all([help(), help("skills")])
  assert.match(commands, /everyplace skills --help/)
  assert.match(commands, /everyplace teleproxy login/)
  assert.match(skills, /everyplace skills <command>/)
  assert.doesNotMatch(commands + skills, /load[o]ut/i)
})

test("writes skills and links them into each agent folder, never over an existing one", (t) => {
  const { home, store } = temp(t)
  mkdirSync(join(home, ".claude", "skills", "mine"), { recursive: true })
  writeFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "my own")
  const report = apply({ items: [item("skill", "mine", "from everyplace"), item("skill", "pdf-tools", "pdf")], store, home })
  assert.equal(readFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "utf8"), "my own")
  assert.ok(report.kept.includes(join(home, ".claude", "skills", "mine")))
  assert.equal(readFileSync(join(home, ".agents", "skills", "mine", "SKILL.md"), "utf8"), "from everyplace")
  assert.equal(readFileSync(join(home, ".claude", "skills", "pdf-tools", "SKILL.md"), "utf8"), "pdf")
  assert.ok(lstatSync(join(home, ".claude", "skills", "pdf-tools")).isSymbolicLink())
})

test("keeps a file edited on this computer and removes only untouched ones", (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("skill", "a", "a1"), item("skill", "b", "b1")], store, home })
  writeFileSync(join(store, "skills", "a", "SKILL.md"), "edited here")
  const second = apply({ items: [item("skill", "a", "a2")], store, home })
  assert.equal(readFileSync(join(store, "skills", "a", "SKILL.md"), "utf8"), "edited here")
  assert.ok(second.kept.includes(join(store, "skills", "a", "SKILL.md")))
  assert.ok(!existsSync(join(store, "skills", "b")))
  assert.ok(!existsSync(join(home, ".claude", "skills", "b")))
  writeFileSync(join(store, "skills", "a", "SKILL.md"), "a1")
  apply({ items: [item("skill", "a", "a3")], store, home })
  assert.equal(readFileSync(join(store, "skills", "a", "SKILL.md"), "utf8"), "a3")
})

test("unpair preserves local links that replace synced skills during cleanup", (t) => {
  const { home, store } = temp(t)
  mkdirSync(join(home, ".gemini"))
  apply({ items: [item("skill", "release", "from Everyplace")], store, home })
  const links = [
    join(home, ".claude", "skills", "release"),
    join(home, ".agents", "skills", "release"),
    join(home, ".gemini", "config", "skills", "release"),
  ]
  const local = join(home, "own-skill")
  mkdirSync(local)
  writeFileSync(join(local, "SKILL.md"), "from this computer")
  const replaced = new Set<string>()
  const { renameSync } = fs
  fs.renameSync = (from, to) => {
    if (from === links[2] && dirname(String(to)) === store) throw Object.assign(new Error("separate mount"), { code: "EXDEV" })
    renameSync(from, to)
  }
  try {
    replaceAfterReadingLink(path => {
      if (links.includes(path) && !replaced.has(path)) {
        replaced.add(path)
        fs.unlinkSync(path)
        symlinkSync(local, path, "dir")
      }
    }, () => detach(store))
  } finally {
    fs.renameSync = renameSync
    syncBuiltinESMExports()
  }
  assert.equal(replaced.size, links.length)
  for (const link of links) {
    assert.equal(fs.readlinkSync(link), local)
    assert.equal(readFileSync(join(link, "SKILL.md"), "utf8"), "from this computer")
    assert.deepEqual(readdirSync(dirname(link)), ["release"])
  }
})

test("sync preserves a local directory that replaces a retired skill link", (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("skill", "deploy", "from Everyplace")], store, home })
  const link = join(home, ".claude", "skills", "deploy")
  replaceAfterReadingLink(path => {
    if (path === link) {
      fs.unlinkSync(link)
      mkdirSync(link)
      writeFileSync(join(link, "SKILL.md"), "from this computer")
    }
  }, () => apply({ items: [], store, home }))
  assert.equal(readFileSync(join(link, "SKILL.md"), "utf8"), "from this computer")
  assert.deepEqual(readdirSync(dirname(link)), ["deploy"])
  assert.equal(existsSync(join(home, ".agents", "skills", "deploy")), false)
})

test("unpair finishes removing a skill link after an interruption", (t) => {
  const { home, store } = temp(t)
  const items = [item("skill", "release", "from Everyplace")]
  apply({ items, store, home })
  const dir = join(home, ".claude", "skills")
  const link = join(dir, "release")
  const { unlinkSync } = fs
  fs.unlinkSync = path => {
    if (String(path) === link || String(path).startsWith(join(store, ".everyplace-removing-"))) throw new Error("interrupted cleanup")
    unlinkSync(path)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(() => detach(store), /interrupted cleanup/)
  } finally {
    fs.unlinkSync = unlinkSync
    syncBuiltinESMExports()
  }
  assert.equal(existsSync(link), false)
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(readdirSync(store).filter(name => name.startsWith(".everyplace-removing-")).length, 1)
  apply({ items, store, home })
  assert.equal(fs.readlinkSync(link), join(store, "skills", "release"))
  assert.deepEqual(readdirSync(dir), ["release"])
  detach(store)
  assert.deepEqual(readdirSync(dir), [])
})

test("scripts are plain files, unsafe names are skipped, connections are listed", (t) => {
  const { home, store } = temp(t)
  const report = apply({
    items: [item("script", "deploy.sh", "touch pwned"), item("skill", "../evil", "x"), item("connection", "Linear", "https://mcp.linear.app/sse")],
    store,
    home,
  })
  assert.equal(statSync(join(store, "scripts", "deploy.sh")).mode & 0o111, 0)
  assert.ok(!existsSync(join(home, "pwned")))
  assert.deepEqual(report.skipped, ["../evil"])
  assert.deepEqual(JSON.parse(readFileSync(join(store, "connections.json"), "utf8")), [{ name: "Linear", url: "https://mcp.linear.app/sse", source: "" }])
})

test("sync leaves a symlinked global file alone without a conflict, and unpair removes the blocks it wrote", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, { kind: "instruction", name: "style.md", body: "Be brief." })
  const { home } = temp(t)
  mkdirSync(join(home, ".claude"))
  mkdirSync(join(home, ".codex"))
  const dotfiles = join(home, "dotfiles", "CLAUDE.md")
  mkdirSync(dirname(dotfiles))
  writeFileSync(dotfiles, "Mine.\n")
  symlinkSync(dotfiles, join(home, ".claude", "CLAUDE.md"))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const log: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => log.push(line) })
  const server = await deviceServer(db)
  try {
    server.approve("u1", ws!.id)
    assert.equal(await run("pair", "--server", server.url), 0)
    assert.equal(await run("sync"), 0)
    assert.equal(readFileSync(dotfiles, "utf8"), "Mine.\n")
    assert.match(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8"), /Be brief\./)
    assert.ok(log.some(line => /left ~\/\.claude\/CLAUDE\.md alone: it is a symlink/.test(line)))
    const [machine] = (await getWorkspace(db, "u1", ws!.id)).machines
    assert.equal(machine!.conflict, false)
    assert.deepEqual(machine!.agentFiles?.map(entry => [entry.agent, entry.instructions?.held]), [["codex", undefined], ["claude", "symlink"]])

    assert.equal(await run("unpair"), 0)
    assert.equal(existsSync(join(home, ".codex", "AGENTS.md")), false)
    assert.equal(readFileSync(dotfiles, "utf8"), "Mine.\n")
  } finally {
    await server.close()
  }
})

test("unpair that can't remove its instructions says so and finishes when run again", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, { kind: "instruction", name: "style.md", body: "Be brief." })
  const { home } = temp(t)
  mkdirSync(join(home, ".codex"))
  const file = join(home, ".codex", "AGENTS.md")
  writeFileSync(file, "Mine.\n")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const run = (...args: string[]) => main(args, { env, log: () => {} })
  const server = await deviceServer(db)
  const { renameSync } = fs
  try {
    server.approve("u1", ws!.id)
    assert.equal(await run("pair", "--server", server.url), 0)
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error("full"), { code: "ENOSPC" })
      renameSync(from, to)
    }
    syncBuiltinESMExports()
    await assert.rejects(run("unpair"), /still in .*AGENTS\.md.*ENOSPC.*Run unpair again/)
    fs.renameSync = renameSync
    syncBuiltinESMExports()
    assert.equal(await run("unpair"), 0)
    assert.equal(readFileSync(file, "utf8"), "Mine.\n")
  } finally {
    fs.renameSync = renameSync
    syncBuiltinESMExports()
    await server.close()
  }
})

test("pair fetches everything, sync picks up changes, removal stops the computer", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, { kind: "skill", name: "pdf-tools", body: "pdf" })
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const log: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => log.push(line) })
  const server = await deviceServer(db)
  try {
    server.approve("u1", ws!.id)
    assert.equal(await run("pair", "--name", "test-box", "--server", server.url), 0)
    assert.equal(statSync(join(home, "data", "config.json")).mode & 0o777, 0o600)
    assert.equal(readFileSync(join(home, ".claude", "skills", "pdf-tools", "SKILL.md"), "utf8"), "pdf")
    const view = await getWorkspace(db, "u1", ws!.id)
    assert.equal(view.machines[0]!.revision, view.revision)
    log.length = 0
    assert.equal(await run("status"), 0)
    assert.ok(log.includes(`Computer ${view.machines[0]!.id}`))

    await saveItem(db, "u1", ws!.id, { kind: "instruction", name: "style.md", body: "Be brief." })
    const project = join(home, "repo")
    mkdirSync(project)
    writeFileSync(join(project, "AGENTS.md"), "project rules")
    const sync = (id: string, origin: string) => run("sync", "--project", project, "--workspace", id, "--server", origin)
    await assert.rejects(sync("ws_other", server.url), /does not match/)
    await assert.rejects(sync(ws!.id, "https://other.example"), /does not match/)
    assert.equal(existsSync(join(project, "CLAUDE.md")), false)
    assert.equal(await sync(ws!.id, server.url), 0)
    assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "project rules")
    assert.equal(readFileSync(join(project, "CLAUDE.md"), "utf8"), "Be brief.")
    assert.equal((await getWorkspace(db, "u1", ws!.id)).machines[0]!.conflict, false)
    assert.equal(readFileSync(join(home, "data", "workspace", "instructions", "style.md"), "utf8"), "Be brief.")

    const path = join(home, "data", "workspace", "instructions", "style.md")
    writeFileSync(path, "Keep this change.")
    assert.equal(await run("sync"), 2)
    const [blocked] = (await getWorkspace(db, "u1", ws!.id)).machines
    assert.equal(blocked!.conflict, true)
    assert.equal(blocked!.revision, -1)
    assert.equal(readFileSync(path, "utf8"), "Keep this change.")
    writeFileSync(path, "Be brief.")
    await run("sync")
    assert.equal((await getWorkspace(db, "u1", ws!.id)).machines[0]!.conflict, false)

    await assert.rejects(run("pair", "--server", server.url), /Already paired/)
    await removeMachine(db, "u1", ws!.id, view.machines[0]!.id)
    assert.equal(await run("sync"), 1)
    assert.match(log.at(-1)!, /removed/)
    assert.equal(await run("unpair"), 0)
    assert.equal(existsSync(join(home, ".claude", "skills", "pdf-tools")), false)
    const backup = readdirSync(join(home, "data")).find(name => name.startsWith("backup-"))
    assert.equal(readFileSync(join(home, "data", backup!, "instructions", "style.md"), "utf8"), "Be brief.")
    assert.equal(existsSync(join(home, "data", "config.json")), false)
  } finally {
    await server.close()
  }
})

test("pair cut short while it saves the pairing can be run again", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const run = (...args: string[]) => main(args, { env, log: () => {} })
  const server = await deviceServer(db)
  const { linkSync, writeFileSync: write } = fs
  // Some file systems, such as exFAT, have no hard links.
  fs.linkSync = (from, to) => { if (!String(to).startsWith(home)) return linkSync(from, to); throw Object.assign(new Error("no hard links"), { code: "EPERM" }) }
  try {
    server.approve("u1", ws!.id)
    fs.writeFileSync = (file, data, options) => {
      if (!String(file).startsWith(join(home, "data", "config.json"))) return write(file, data, options)
      write(file, String(data).slice(0, 20), options)
      throw Object.assign(new Error("full"), { code: "ENOSPC" })
    }
    syncBuiltinESMExports()
    await assert.rejects(run("pair", "--server", server.url), { code: "ENOSPC" })
    fs.writeFileSync = write
    syncBuiltinESMExports()
    server.approve("u1", ws!.id)
    assert.equal(await run("pair", "--server", server.url), 0)
    assert.equal(await run("sync"), 0)
    assert.deepEqual(readdirSync(join(home, "data")).filter(name => name.startsWith("config")), ["config.json"])
  } finally {
    Object.assign(fs, { linkSync, writeFileSync: write })
    syncBuiltinESMExports()
    await server.close()
  }
})

test("pair keeps the pairing another command saved first", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const { home } = temp(t)
  const data = join(home, "data")
  mkdirSync(data)
  const server = await deviceServer(db)
  const lock = new DatabaseSync(join(data, "sync-revision.db"))
  try {
    lock.exec("BEGIN IMMEDIATE")
    server.approve("u1", ws!.id)
    const pairing = main(["pair", "--server", server.url], { env: { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "" }, log: () => {} })
    const failed = assert.rejects(pairing, /Another command paired this computer first/)
    await sleep(300)
    assert.equal(existsSync(join(data, "config.json")), false)
    writeFileSync(join(data, "config.json"), "theirs")
    lock.exec("ROLLBACK")
    await failed
    assert.equal(readFileSync(join(data, "config.json"), "utf8"), "theirs")
  } finally {
    lock.close()
    await server.close()
  }
})

test("sync keeps non-file entries in the store and never links them into an agent or project", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  const skill = join(store, "skills/pdf/SKILL.md")
  const rules = join(store, "project/AGENTS.md")
  for (const path of [project, skill, rules]) mkdirSync(path, { recursive: true })
  const items = [item("skill", "pdf", "Read PDFs"), item("instruction", "style.md", "Brief")]
  const report = apply({ items, store, home, project })
  assert.deepEqual(report.kept, [skill, rules])
  assert.ok(lstatSync(skill).isDirectory() && lstatSync(rules).isDirectory())
  assert.ok(!existsSync(join(home, ".agents/skills/pdf")))
  assert.ok(!existsSync(join(project, "AGENTS.md")))
  assert.equal(readFileSync(join(project, "CLAUDE.md"), "utf8"), "Brief")

  rmSync(skill, { recursive: true })
  rmSync(rules, { recursive: true })
  apply({ items, store, home, project })
  assert.equal(readFileSync(join(home, ".agents/skills/pdf/SKILL.md"), "utf8"), "Read PDFs")
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Brief")
})

test("a local file named like a temporary download survives sync", (t) => {
  const { home, store } = temp(t)
  const sibling = join(store, "scripts", "release.sh.everyplace-tmp")
  mkdirSync(join(store, "scripts"), { recursive: true })
  writeFileSync(sibling, "my local file")
  apply({ items: [item("script", "release.sh", "echo hello")], store, home })
  assert.equal(readFileSync(sibling, "utf8"), "my local file")
})

test("pair --watch keeps the new computer in sync until its pairing is removed", { timeout: 30_000 }, async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, { kind: "skill", name: "pdf-tools", body: "pdf" })
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const log: string[] = []
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", ws!.id)
  const watching: Promise<number> = main(["pair", "--watch", "--profile", ws!.id, "--interval", "0.05", "--server", server.url], { env, minIntervalMs: 50, log: (line: string) => log.push(line) })
  const skill = (name: string) => join(home, ".claude", "skills", name, "SKILL.md")
  const arrives = async (name: string) => {
    while (!existsSync(skill(name))) await sleep(50, undefined, { signal: t.signal })
  }
  await Promise.race([watching, arrives("pdf-tools")])
  await saveItem(db, "u1", ws!.id, { kind: "skill", name: "later", body: "later" })
  await Promise.race([watching, arrives("later")])
  assert.equal(readFileSync(skill("later"), "utf8"), "later")
  assert.ok(!log.some(line => line.startsWith("Keep it in sync with")))

  const [machine] = (await getWorkspace(db, "u1", ws!.id)).machines
  await removeMachine(db, "u1", ws!.id, machine!.id)
  assert.equal(await watching, 1)
})

test("pair --watch run again on a paired computer starts the watcher again", { timeout: 30_000 }, async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const log: string[] = []
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", ws!.id)
  const run = (origin: string, profile = ws!.id) => main(["pair", "--watch", "--skills-only", "--interval", "0.05", "--server", origin, "--profile", profile], { env, minIntervalMs: 50, log: (line: string) => log.push(line) })
  assert.equal(await main(["pair", "--server", server.url], { env, log() {} }), 0)
  await assert.rejects(run("https://other.example"), /^Error: Already paired\. Keep it in sync with: everyplace sync --watch/)
  await assert.rejects(run(server.url, "another-profile"), /^Error: Already paired\. /)

  await saveItem(db, "u1", ws!.id, { kind: "skill", name: "later", body: "later" })
  const watching: Promise<number> = run(server.url)
  const skill = join(home, ".claude", "skills", "later", "SKILL.md")
  await Promise.race([watching, (async () => {
    while (!existsSync(skill)) await sleep(50, undefined, { signal: t.signal })
  })()])
  assert.equal(readFileSync(skill, "utf8"), "later")
  assert.deepEqual(log.slice(0, 2), [`Already paired with ${ws!.name}, so its settings in Computers stay as they are. To switch profiles, run everyplace unpair first.`, "Keeping it in sync. Leave this running, or press Ctrl+C to stop."])

  const [machine] = (await getWorkspace(db, "u1", ws!.id)).machines
  assert.ok(!machine!.skillsOnly)
  await removeMachine(db, "u1", ws!.id, machine!.id)
  assert.equal(await watching, 1)
})

test("pair names a sync command that runs: through npx when it was run through npx", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const server = await deviceServer(db)
  t.after(() => server.close())
  for (const [npm, cli] of [[{ npm_command: "exec" }, `npx --yes --allow-remote=root --package=${server.url}/everyplace.tgz everyplace`], [{}, "everyplace"]] as const) {
    const { home } = temp(t)
    const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "", ...npm }
    const log: string[] = []
    const run = () => main(["pair", "--server", server.url], { env, log: (line: string) => log.push(line) })
    server.approve("u1", ws!.id)
    assert.equal(await run(), 0)
    assert.equal(log.at(-1), `Keep it in sync with: ${cli} sync --watch`)
    const paired = { message: `Already paired. Keep it in sync with: ${cli} sync --watch\nRun ${cli} unpair before switching profiles.` }
    await assert.rejects(run(), paired)
    await assert.rejects(main(["pair", "--watch", "--server", "https://other.example"], { env, log() {} }), paired)
  }
})

test("Doctor verifies installed files and skill links on an unchanged poll without repairing or uploading them", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const id = ws!.id
  await saveItem(db, "u1", id, { kind: "skill", name: "pdf", body: "Original" })
  const { home } = temp(t)
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", id)
  assert.equal(await main(["pair", "--server", server.url], { env, log() {} }), 0)
  const store = join(data, "workspace")
  const where = { home, data, store, config: join(data, "config.json") }
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  const { revision } = await getWorkspace(db, "u1", id)
  const codexHome = join(home, "codex-profile")
  mkdirSync(codexHome)
  writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.tool]\ncommand = "executor"')
  // The scan of the real disk has its own test below: on a busy computer it can outlast its time limit.
  const scanned = { atLeast: 0, atMost: 4096, entries: 1, complete: true, mirrors: 1, total: 1 << 30, categories: [] }
  async function check(extraEnv = {}, realScan = false) {
    await requestDoctor(db, "u1", id)
    await syncOnce({ config, where, applied: revision, since: revision, env: { ...env, CODEX_HOME: codexHome, ...extraEnv }, log() {}, diskCheck: realScan ? undefined : async () => scanned })
    return (await getWorkspace(db, "u1", id)).machines[0]!.doctor!.result
  }
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    mcpServers: { proxy: { url: "https://executor.example/mcp" } },
    projects: { private: { mcpServers: { tool: { command: "private" } } } },
  }))
  const first = await check()
  assert.equal(first?.changed, 0)
  assert.deepEqual(first?.disk, scanned)
  assert.deepEqual(first?.mcp?.claude, { configured: 1, executor: 1 })
  assert.deepEqual(first?.mcp?.codex, { configured: 1, executor: 1 })
  assert.doesNotMatch(JSON.stringify(first), /private|example|proxy/)
  writeFileSync(join(home, ".claude.json"), "{")
  const file = join(store, "skills/pdf/SKILL.md")
  writeFileSync(file, "private local changes")
  const link = join(home, ".agents/skills/pdf")
  rmSync(link)
  const result = await check({ NODE_OPTIONS: "--invalid-option" }, true)
  assert.equal(result?.disk, undefined)
  assert.equal(result?.changed, 2)
  assert.equal(result?.mcp?.claude, null)
  assert.equal(readFileSync(file, "utf8"), "private local changes")
  assert.equal(existsSync(link), false)
  rmSync(join(store, ".everyplace-manifest.json"))
  assert.equal((await check())?.changed, null)
})

test("Doctor's disk scan reports only totals and counts and leaves the files it finds", async (t) => {
  const { home } = temp(t)
  const mirror = join(home, "overflow/mirror/private-project")
  mkdirSync(mirror, { recursive: true })
  const marker = join(mirror, ".fleetjobs-mirror-used")
  writeFileSync(marker, "private marker")
  const old = new Date(Date.now() - 4 * 86_400_000)
  utimesSync(marker, old, old)
  const script = fileURLToPath(new URL("../cli/src/doctor-disk.mjs", import.meta.url))
  const { stdout } = await execFileAsync(process.execPath, [script], { cwd: home, env: { HOME: home } })
  const disk = JSON.parse(stdout)
  assert.deepEqual(Object.keys(disk).sort(), ["atLeast", "atMost", "categories", "complete", "entries", "mirrors", "total"])
  // A scan cut short by its time budget says so and may not have reached the mirror.
  assert.ok(disk.complete ? disk.mirrors === 1 : disk.mirrors <= 1, stdout)
  assert.ok(disk.total > 0)
  for (const category of disk.categories) assert.deepEqual(Object.keys(category), ["source", "atLeast", "atMost", "entries"])
  assert.ok(disk.atMost === null || disk.atMost >= disk.atLeast)
  assert.equal(readFileSync(marker, "utf8"), "private marker")
  assert.doesNotMatch(stdout, /private|overflow/)
})

test("project sync links only requested settings, preserves local files and detaches cleanly", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  mkdirSync(project)
  writeFileSync(join(project, "CLAUDE.md"), "local")
  const items = [item("instruction", "style.md", "Brief"), item("connection", "docs", "https://example.org/mcp")]
  apply({ items, store, home })
  assert.deepEqual(readdirSync(project), ["CLAUDE.md"])
  const report = apply({ items, store, home, project })
  assert.deepEqual(report.local, [join(project, "CLAUDE.md")])
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Brief")
  assert.equal(readFileSync(join(project, ".codex/config.toml"), "utf8"), '[mcp_servers."everyplace_docs"]\nurl = "https://example.org/mcp"\n')
  assert.equal(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers.everyplace_docs.url, "https://example.org/mcp")
  apply({ items: [item("instruction", "style.md", "Updated")], store, home, project })
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Updated")
  assert.ok(!existsSync(join(project, ".mcp.json")))
  apply({ items, store, home })
  assert.ok(!existsSync(join(project, "AGENTS.md")))
  assert.equal(readFileSync(join(project, "CLAUDE.md"), "utf8"), "local")
})

test("project sync keeps an opt-in instruction out of project files", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  mkdirSync(project)
  mkdirSync(join(home, ".claude"))
  apply({ items: [
    item("instruction", "shared.md", "Shared."),
    { ...item("instruction", "prefer.md", "Only Claude."), optIn: true, disabledAgents: ["codex", "gemini", "antigravity"] },
  ], store, home, project })
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Shared.")
  assert.equal(readFileSync(join(project, "CLAUDE.md"), "utf8"), "Shared.")
  assert.match(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), /Only Claude\./)
})

test("project sync writes each connection only for the agents it is enabled for", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  mkdirSync(project)
  const docs = item("connection", "docs", "https://example.org/mcp")
  const wiki = item("connection", "wiki", "https://example.net/mcp")
  const servers = () => Object.keys(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers)
  apply({ items: [{ ...docs, disabledAgents: ["codex"] }, { ...wiki, disabledAgents: ["claude"] }], store, home, project })
  assert.deepEqual(servers(), ["everyplace_docs"])
  assert.equal(readFileSync(join(project, ".codex/config.toml"), "utf8"), '[mcp_servers."everyplace_wiki"]\nurl = "https://example.net/mcp"\n')
  apply({ items: [{ ...docs, disabledAgents: ["codex", "claude"] }, { ...wiki, disabledAgents: ["claude"] }], store, home, project })
  assert.ok(!existsSync(join(project, ".mcp.json")))
  assert.ok(existsSync(join(project, ".codex/config.toml")))
  apply({ items: [{ ...docs, disabledAgents: ["codex", "claude"] }], store, home, project })
  assert.ok(!existsSync(join(project, ".codex/config.toml")))
})

test("project sync leaves a redirected Codex configuration directory alone", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  mkdirSync(project)
  symlinkSync(home, join(project, ".codex"), "dir")
  const items = [{ ...item("connection", "Google Drive", "https://example.org/mcp"), id: "it_drive" }]
  const report = apply({ items, store, home, project })
  assert.deepEqual(report.local, [join(project, ".codex")])
  assert.equal(existsSync(join(home, "config.toml")), false)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers), ["everyplace_it_drive"])
})

test("project servers have distinct stable keys and valid URLs even when display names collide", t => {
  const { home, store } = temp(t)
  const project = join(home, "repo")
  const items = ["github", "Google Drive", "Google-Drive-it_two"].map((name, i) => ({
    ...item("connection", name, "https://example.org/a\u007fb"), id: ["it_one", "it_two", "it_three"][i],
  }))
  const keys = ["everyplace_it_one", "everyplace_it_two", "everyplace_it_three"]
  for (const name of ["github", "renamed"]) {
    items[0]!.name = name
    apply({ items, store, home, project })
    const json = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8"))
    assert.deepEqual(Object.keys(json.mcpServers), keys)
    const toml = readFileSync(join(project, ".codex/config.toml"), "utf8")
    assert.equal(toml, keys.map(key => `[mcp_servers."${key}"]\nurl = "https://example.org/a%7Fb"\n`).join("\n"))
  }
})

test("sync imports local files and unpair backs them up outside the next workspace", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "user")
  const [row] = executorImport([{ kind: "skill", name: "notes", body: "read", localFiles: attachmentDigest(["notes.txt", "package.json"]) }])
  assert.ok(row?.kind === "skill")
  await saveItem(db, "user", ws!.id, { ...row, kind: "skill", source: importSource(row) })
  const { home } = temp(t)
  const data = join(home, "data")
  const from = join(home, "source")
  mkdirSync(join(from, "notes"), { recursive: true })
  writeFileSync(join(from, "notes", "SKILL.md"), "read")
  writeFileSync(join(from, "notes", "notes.txt"), "local only")
  writeFileSync(join(from, "notes", "package.json"), "{}")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "" }
  const run = (...args: string[]) => main(args, { env, log: () => {} })
  const server = await deviceServer(db)
  try {
    server.approve("user", ws!.id)
    await run("pair", "--name", "test-box", "--server", server.url)
    assert.ok(!existsSync(join(home, ".agents/skills/notes")))
    assert.equal(await run("sync", "--sidecars-from", from), 0)
    const installed = join(home, ".agents/skills/notes")
    assert.equal(readFileSync(join(installed, "notes.txt"), "utf8"), "local only")
    mkdirSync(join(installed, "node_modules"))
    writeFileSync(join(installed, "node_modules/local.js"), "user file")
    assert.equal(await run("sync"), 0)
    assert.equal(await run("unpair"), 0)
    assert.ok(!existsSync(installed))
    const workspace = readdirSync(data).find(name => name.startsWith("backup-") && !name.startsWith("backup-sidecars-"))
    assert.equal(readFileSync(join(data, workspace!, "skills/notes/node_modules/local.js"), "utf8"), "user file")
    assert.ok(!existsSync(join(data, "sidecars")))
    const backup = readdirSync(data).find(name => name.startsWith("backup-sidecars-"))
    assert.equal(readFileSync(join(data, backup!, "notes/notes.txt"), "utf8"), "local only")
  } finally {
    await server.close()
  }
})

test("toggling a skill only changes managed links for the selected agent", (t) => {
  const { home, store } = temp(t)
  const skill = item("skill", "notes", "Notes")
  const claude = join(home, ".claude", "skills", skill.name)
  const codex = join(home, ".agents", "skills", skill.name)
  apply({ items: [skill], store, home })
  apply({ items: [{ ...skill, disabledAgents: ["claude"] }], store, home })
  assert.ok(!existsSync(claude))
  assert.ok(existsSync(codex))
  mkdirSync(claude)
  writeFileSync(join(claude, "SKILL.md"), "mine")
  apply({ items: [{ ...skill, disabledAgents: ["codex"] }], store, home })
  assert.ok(!existsSync(codex))
  assert.equal(readFileSync(join(claude, "SKILL.md"), "utf8"), "mine")
  apply({ items: [skill], store, home })
  assert.equal(readFileSync(join(codex, "SKILL.md"), "utf8"), "Notes")
})

test("enrolled Codex preferences update without reformatting the rest of the TOML", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }))
  for (const dir of [".claude", ".codex"]) mkdirSync(join(home, dir), { recursive: true })
  const codex = join(home, ".codex/config.toml")
  const toml = ["note = '''", 'model_reasoning_effort = "high"', "'''", "  'model_reasoning_effort' = 'high' # keep", "  model_context_window = 200_000 # keep", "[profiles.work]", 'model_reasoning_effort = "high"', ""].join("\r\n")
  writeFileSync(codex, toml)
  writeFileSync(join(home, ".claude/settings.json"), "{}")
  const publish = (effort: string, contextWindow: number) => {
    const body = JSON.stringify({ laptop: { codex: { model_reasoning_effort: effort, model_context_window: contextWindow }, claude: {} } })
    apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
  }
  const run = (...args: string[]) => main(["settings", ...args], { env, log() {} })
  publish("high", 200_000)
  assert.equal(await run("enable", "laptop"), 0)
  assert.equal(readFileSync(codex, "utf8"), toml)
  publish("medium", 300_000)
  assert.equal(await run("apply"), 0)
  assert.equal(readFileSync(codex, "utf8"), toml.replace("'high' # keep", '"medium" # keep').replace("200_000", "300000"))
})

for (const { agent, file, preference, before, after } of [
  { agent: "codex", file: ".codex/config.toml", preference: "model_reasoning_effort", before: "high", after: "medium" },
  { agent: "claude", file: ".claude/settings.json", preference: "theme", before: "dark", after: "light" },
]) {
  test(`a ${agent}-only profile enrolls and syncs without the other agent`, async t => {
    const { home } = temp(t)
    const env = { EVERYPLACE_TEST_HOME: home }
    const where = paths(env)
    mkdirSync(where.data, { recursive: true })
    writeFileSync(where.config, JSON.stringify({ server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }))
    const config = join(home, file)
    const other = agent === "codex" ? "claude" : "codex"
    const otherDir = join(home, "." + other)
    const otherFile = join(otherDir, other === "codex" ? "config.toml" : "settings.json")
    const local = (value: string) => agent === "codex" ? `${preference} = "${value}"\n` : JSON.stringify({ [preference]: value })
    mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, local(before))
    const publish = (laptop: object) => apply({ items: [item("script", "agent-settings.json", JSON.stringify({ laptop }))], store: where.store, home })
    const run = (...args: string[]) => main(["settings", ...args], { env, log() {} })
    publish({ [agent]: { [preference]: before } })
    assert.equal(await run("enable", "laptop"), 0)
    publish({ [agent]: { [preference]: after } })
    assert.equal(await run("apply"), 0)
    assert.equal(await run("check"), 0)
    assert.equal(readFileSync(config, "utf8"), local(after))
    assert.ok(!existsSync(otherDir))

    mkdirSync(otherDir)
    writeFileSync(otherFile, other === "codex" ? "" : "{}")
    publish({ [agent]: { [preference]: before }, [other]: {} })
    assert.equal(await run("apply"), 2)
    assert.equal(readFileSync(config, "utf8"), local(after))
    publish({ [agent]: { [preference]: after }, [other]: {} })
    assert.equal(await run("enable", "laptop"), 0)
    publish({ [agent]: { [preference]: before } })
    assert.equal(await run("apply"), 2)
    assert.equal(readFileSync(config, "utf8"), local(after))
  })
}

test("Claude account folders get the synced preferences and keep the ones changed by hand", async t => {
  const { home } = temp(t)
  const env: Record<string, string> = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }))
  const enrolled = join(home, ".claude/settings.json")
  const account = (name: string) => join(where.data, "accounts/claude", name, "settings.json")
  for (const [file, text] of [
    [enrolled, '{"theme":"dark","promptCacheTtl":"5m"}'],
    [account("one"), '{"theme":"dark","model":"kept","permissions":{"allow":[]}}'],
    [account("two"), '{"theme":"auto","promptCacheTtl":"5m"}'],
  ] as const) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const publish = (claude: object) => apply({ items: [item("script", "agent-settings.json", JSON.stringify({ laptop: { claude } }))], store: where.store, home })
  const run = (...args: string[]) => main(["settings", ...args], { env, log() {} })
  publish({ theme: "dark", promptCacheTtl: "5m" })
  assert.equal(await run("enable", "laptop"), 0)
  assert.equal(JSON.parse(readFileSync(account("one"), "utf8")).promptCacheTtl, "5m")
  publish({ theme: "light", promptCacheTtl: "1h" })
  assert.equal(await run("check"), 2)
  assert.equal(await run("apply"), 0)
  assert.deepEqual(JSON.parse(readFileSync(enrolled, "utf8")), { theme: "light", promptCacheTtl: "1h" })
  assert.deepEqual(JSON.parse(readFileSync(account("one"), "utf8")), { theme: "light", model: "kept", permissions: { allow: [] }, promptCacheTtl: "1h" })
  assert.deepEqual(JSON.parse(readFileSync(account("two"), "utf8")), { theme: "auto", promptCacheTtl: "1h" })

  // A session the launcher started points CLAUDE_CONFIG_DIR at its account folder. The enrolled file stays the same one.
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  const agentEnv = { CLAUDE_CONFIG_DIR: dirname(account("one")) }
  assert.equal(syncSettings({ ...where, agentEnv }, config, "check"), "synced")
})

test("a history minimum reaches enrolled Claude and launcher accounts without shortening local history", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const enrolled = join(home, ".claude/settings.json")
  const account = (name: string) => join(where.data, "accounts/claude", name, "settings.json")
  for (const [file, text] of [[enrolled, '{"theme":"light"}'], [account("one"), '{"cleanupPeriodDays":60}'], [account("two"), '{"cleanupPeriodDays":730}']]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const publish = (_historyDays?: number) => {
    const body = JSON.stringify({ laptop: { claude: { theme: "light" } }, _historyDays, _shared: { claude: { attribution: { pr: "" } }, codex: { hooks: {} } } })
    apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
  }
  publish()
  assert.equal(syncSettings(where, config, "enable", "laptop"), "synced")
  const gemini = join(home, ".gemini/settings.json")
  mkdirSync(dirname(gemini), { recursive: true })
  writeFileSync(join(home, ".gemini/hooks.json"), "unrelated file")
  writeFileSync(gemini, '{"general":{"sessionRetention":{"enabled":true,"maxCount":10}}}')
  publish(365)
  assert.equal(syncSettings(where, config, "check"), "pending")
  assert.equal(syncSettings(where, config), "synced")
  assert.deepEqual(JSON.parse(readFileSync(enrolled, "utf8")), { theme: "light", cleanupPeriodDays: 365, attribution: { pr: "" } })
  assert.deepEqual(JSON.parse(readFileSync(gemini, "utf8")).general.sessionRetention, { enabled: false, maxCount: 10 })
  assert.equal(JSON.parse(readFileSync(account("one"), "utf8")).cleanupPeriodDays, 365)
  assert.equal(JSON.parse(readFileSync(account("two"), "utf8")).cleanupPeriodDays, 730)
  const report = {}
  assert.equal(syncSettings(where, config, "check", undefined, report), "synced")
  assert.deepEqual(report, { historyDays: 365 })
  publish(0)
  assert.equal(syncSettings(where, config), "conflict")
})

test("a history minimum reports Codex limits without overwriting them", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const file = join(home, ".codex/config.toml")
  mkdirSync(dirname(file), { recursive: true })
  const body = JSON.stringify({ laptop: { codex: {} }, _historyDays: 365 })
  apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
  for (const limit of ["max_bytes = 4096", 'persistence = "none"']) {
    const text = "[history]\n" + limit + "\n"
    writeFileSync(file, text)
    assert.equal(syncSettings(where, config, "enable", "laptop"), "conflict")
    assert.equal(readFileSync(file, "utf8"), text)
  }
  writeFileSync(file, "")
  assert.equal(syncSettings(where, config, "enable", "laptop"), "synced")
})

test("a profile with its own data folder still syncs the computer's Claude account folders", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, ".local/share/everyplace/profiles/Personal/data") })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const enrolled = join(home, ".claude/settings.json")
  const account = join(home, ".local/share/everyplace/accounts/claude/one/settings.json")
  for (const file of [enrolled, account]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{"theme":"dark"}')
  }
  const publish = (theme: string) => apply({ items: [item("script", "agent-settings.json", JSON.stringify({ laptop: { claude: { theme } } }))], store: where.store, home })
  publish("dark")
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  publish("light")
  assert.equal(syncSettings(where, config), "synced")
  assert.deepEqual(JSON.parse(readFileSync(account, "utf8")), { theme: "light" })
  // Inside a session of that account the enrolled file is still the one in the home folder.
  assert.equal(syncSettings({ ...where, agentEnv: { CLAUDE_CONFIG_DIR: dirname(account) } }, config, "check"), "synced")
})

test("Claude login cache defaults follow enrollment once and later manual overrides survive", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const enrolled = join(home, ".claude/settings.json")
  const account = join(where.data, "accounts/claude/one/settings.json")
  const claude = { promptCacheTtl: "5m", subagentPromptCacheTtl: "5m" }
  const login = {
    forceLoginMethod: "claudeai", autoContinueAtUsageLimit: true,
    statusLine: { type: "command", command: `'${join(dirname(account), "launch.mjs")}' --teleproxy-status-line` },
    promptCacheTtl: "1h", subagentPromptCacheTtl: "1h",
  }
  mkdirSync(dirname(enrolled), { recursive: true })
  mkdirSync(dirname(account), { recursive: true })
  writeFileSync(enrolled, JSON.stringify(claude))
  writeFileSync(account, JSON.stringify(login))
  apply({ items: [item("script", "agent-settings.json", JSON.stringify({ laptop: { claude } }))], store: where.store, home })
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  assert.deepEqual(JSON.parse(readFileSync(account, "utf8")), { ...login, ...claude })
  writeFileSync(account, JSON.stringify(login))
  const later = join(where.data, "accounts/claude/two/settings.json")
  mkdirSync(dirname(later))
  writeFileSync(later, JSON.stringify({ ...login, promptCacheTtl: "5m" }))
  assert.equal(syncSettings(where, config, "check"), "pending")
  assert.equal(syncSettings(where, config), "synced")
  assert.deepEqual(JSON.parse(readFileSync(account, "utf8")), login)
  assert.deepEqual(JSON.parse(readFileSync(later, "utf8")), { ...login, ...claude })
})

test("shared hooks reach both agents once enabled, keep local ones and wait for approval when they change", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const enrolled = join(home, ".claude/settings.json")
  const account = join(where.data, "accounts/claude/one/settings.json")
  const codexHooks = join(home, ".codex/hooks.json")
  const group = (command: string) => ({ hooks: [{ type: "command", command }] })
  const local = { PreToolUse: [{ matcher: "Bash", ...group("gate") }], UserPromptSubmit: [group("mine")] }
  for (const [file, text] of [
    [enrolled, JSON.stringify({ theme: "dark", attribution: { commit: "" }, hooks: local })],
    [account, '{"theme":"dark"}'],
    [join(home, ".codex/config.toml"), 'model_reasoning_effort = "high"\n[mcp_servers.everyplace]\ncommand = "everyplace"\n'],
  ] as const) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const _codexMcp = { only: "everyplace", apps: false, remove: ["node_repl", "cua_repl"] }
  const publish = (theme: string, _shared?: object) => apply({ items: [item("script", "agent-settings.json",
    JSON.stringify({ laptop: { codex: { model_reasoning_effort: "high" }, claude: { theme } }, _shared, _codexMcp }))], store: where.store, home })
  const shared = (command: string) => ({ claude: { attribution: { pr: "" }, hooks: { UserPromptSubmit: [group(command)] } }, codex: { hooks: { UserPromptSubmit: [group(command)] } } })
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"))

  publish("dark", shared("first"))
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  assert.deepEqual(read(enrolled), { theme: "dark", attribution: { commit: "", pr: "" }, hooks: { ...local, UserPromptSubmit: [group("mine"), group("first")] } })
  assert.deepEqual(read(account), { theme: "dark", attribution: { pr: "" }, hooks: { UserPromptSubmit: [group("first")] } })
  assert.deepEqual(read(codexHooks), { hooks: { UserPromptSubmit: [group("first")] } })
  assert.equal(syncSettings(where, config, "check"), "synced")
  // A sync without new items only enforces the MCP policy.
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.deepEqual(read(codexHooks), { hooks: { UserPromptSubmit: [group("first")] } })

  // Ordinary settings still follow the workspace, together with the approved hooks.
  publish("light", shared("first"))
  assert.equal(syncSettings(where, config), "synced")
  assert.equal(read(enrolled).theme, "light")

  publish("light", shared("second"))
  assert.equal(syncSettings(where, config), "conflict")
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.deepEqual(read(codexHooks), { hooks: { UserPromptSubmit: [group("first")] } })
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  assert.deepEqual(read(enrolled).hooks, { ...local, UserPromptSubmit: [group("mine"), group("second")] })
  assert.deepEqual(read(codexHooks), { hooks: { UserPromptSubmit: [group("second")] } })

  // A shared hook that matches a local one does not take it over.
  publish("light", shared("mine"))
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  assert.deepEqual(read(enrolled).hooks, local)
  assert.deepEqual(read(codexHooks), { hooks: { UserPromptSubmit: [group("mine")] } })
  // Deleted here, it comes back as a shared one and leaves with it.
  writeFileSync(enrolled, JSON.stringify({ ...read(enrolled), hooks: { PreToolUse: local.PreToolUse } }))
  assert.equal(syncSettings(where, config), "synced")
  assert.deepEqual(read(enrolled).hooks, local)

  publish("light")
  assert.equal(syncSettings(where, config, "sync", "laptop"), "synced")
  assert.deepEqual(read(enrolled).hooks, { PreToolUse: local.PreToolUse })
  assert.deepEqual(read(codexHooks), { hooks: {} })

  for (const bad of [{ gemini: {} }, { codex: { attribution: {} } }, { claude: { permissions: {} } }, { claude: { hooks: { Stop: [{ hooks: [{ type: "http", url: "x" }] }] } } }]) {
    publish("light", bad)
    assert.equal(syncSettings(where, config, "sync", "laptop"), "conflict")
  }
})

test("only enrolled preferences follow the paired workspace and local edits win", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const id = ws!.id
  const server = await deviceServer(db)
  t.after(() => server.close())
  server.approve("u1", id)
  const run = (...args: string[]) => main(args, { env, log() {}, diskCheck: async () => undefined })
  assert.equal(await run("pair", "--server", server.url), 0)
  for (const dir of [".claude", ".codex"]) mkdirSync(join(home, dir), { recursive: true })
  const codex = join(home, ".codex/config.toml")
  const claude = join(home, ".claude/settings.json")
  const toml = 'model_reasoning_effort = "high" # keep\n[profiles.work]\nmodel_reasoning_effort = "high"\n'
  writeFileSync(codex, toml)
  writeFileSync(claude, '{"theme":"dark","env":{"ANTHROPIC_BASE_URL":"http://localhost:8318","KEEP":"yes"}}')
  const publish = async (effort: string, theme: string, url = "http://localhost:8318", extra = {}) => {
    const laptop = { codex: { model_reasoning_effort: effort }, claude: { theme, env: { ANTHROPIC_BASE_URL: url }, ...extra } }
    const old = (await getWorkspace(db, "u1", id)).items.find(item => item.name === "agent-settings.json")
    await saveItem(db, "u1", id, { id: old?.id, version: old?.version, kind: "script", name: "agent-settings.json", body: JSON.stringify({ laptop }) })
  }
  await publish("high", "dark")
  assert.equal(await run("sync"), 0)
  assert.equal(await run("settings", "check"), 2)
  assert.equal(await run("settings", "enable", "laptop"), 0)
  await publish("medium", "light")
  await requestDoctor(db, "u1", id)
  assert.equal(await run("sync"), 0)
  assert.equal((await getWorkspace(db, "u1", id)).machines[0]!.doctor!.result?.files?.settings, "synced")
  assert.equal(readFileSync(codex, "utf8"), toml.replace('"high"', '"medium"'))
  assert.deepEqual(JSON.parse(readFileSync(claude, "utf8")), { theme: "light", env: { ANTHROPIC_BASE_URL: "http://localhost:8318", KEEP: "yes" } })
  assert.equal(await run("settings", "check"), 0)
  const { config, data } = paths(env)
  const paired = readFileSync(config, "utf8")
  writeFileSync(config, JSON.stringify({ ...JSON.parse(paired), token: "other" }))
  assert.equal(await run("settings", "check"), 2)
  writeFileSync(config, paired)
  assert.equal(readdirSync(join(data, "private/settings-backups")).length, 2)
  await publish("low", "dark", "https://example.com")
  assert.equal(await run("sync"), 2)
  assert.equal(await run("settings", "apply"), 2)
  await publish("low", "dark", undefined, { hooks: {} })
  assert.equal(await run("sync"), 2)
  assert.equal(await run("settings", "apply"), 2)
  assert.equal(readFileSync(codex, "utf8"), toml.replace('"high"', '"medium"'))
  await publish("low", "dark")
  writeFileSync(codex, toml)
  assert.equal(await run("sync"), 2)
  assert.equal(await run("settings", "apply"), 2)
  assert.equal(JSON.parse(readFileSync(claude, "utf8")).theme, "light")
  rmSync(codex)
  symlinkSync(claude, codex)
  assert.equal(await run("sync"), 2)
  assert.equal(await run("settings", "apply"), 2)
  assert.equal(await run("settings", "disable"), 0)
  assert.equal(await run("settings", "check"), 2)
})

test("skills-only sync removes managed project connections and keeps local files and skill links", async t => {
  const db = testDb()
  const { id } = (await initializeWorkspaces(db, "owner"))[0]!
  await saveItem(db, "owner", id, { kind: "connection", name: "Work", body: "https://work.example/mcp" })
  await saveItem(db, "owner", id, { kind: "instruction", name: "style.md", body: "Work instructions" })
  await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Notes" })
  const server = await deviceServer(db)
  t.after(() => server.close())
  for (const restricted of [true, false]) {
    const { home } = temp(t)
    const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
    const log: string[] = []
    const run = (...args: string[]) => main(args, { env, log: (line: string) => log.push(line) })
    server.approve("owner", id)
    const project = join(home, "repo")
    mkdirSync(project)
    writeFileSync(join(project, "AGENTS.md"), "Local instructions")
    const connections = () => JSON.parse(readFileSync(join(paths(env).store, "connections.json"), "utf8"))
    assert.equal(await run("pair", "--server", server.url, ...(restricted ? ["--skills-only"] : [])), 0)
    assert.equal(connections().length, restricted ? 0 : 1)
    assert.equal(await run("sync", "--project", project), 0)
    for (const file of [".mcp.json", ".codex/config.toml", "CLAUDE.md"])
      assert.equal(existsSync(join(project, file)), !restricted)
    if (!restricted) assert.equal(await run("sync", "--skills-only", "--project", project), 0)
    await requestDoctor(db, "owner", id)
    assert.equal(await run("sync", "--project", project), 0)
    const checked = (await getWorkspace(db, "owner", id)).machines.find(m => m.doctor?.result)
    assert.ok(checked?.doctor?.result)
    assert.equal(checked.doctor.result.disk, undefined)
    assert.deepEqual(connections(), [])
    for (const file of [".mcp.json", ".codex/config.toml", "CLAUDE.md"])
      assert.equal(existsSync(join(project, file)), false)
    assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Local instructions")
    assert.equal(readFileSync(join(home, ".agents/skills/notes/SKILL.md"), "utf8"), "Notes")
    assert.equal(await run("status"), 0)
    assert.ok(log.includes("Last sync: skills only"))
  }
})

test("settings rejects duplicate JSON keys and preserves TOML formatting across multi-key edits", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }))
  for (const dir of [".claude", ".codex"]) mkdirSync(join(home, dir), { recursive: true })
  const codex = join(home, ".codex/config.toml")
  const claude = join(home, ".claude/settings.json")
  const toml = [
    'model = "gpt-5" # keep',
    "note = '''",
    'model_reasoning_effort = "high"',
    "'''",
    "  'model_reasoning_effort' = 'high' # keep",
    "  model_context_window = 200_000 # keep",
    'model_verbosity = "low" # keep',
    "[profiles.work]",
    'model_reasoning_effort = "high"',
    "",
  ].join("\r\n")
  writeFileSync(codex, toml)
  writeFileSync(claude, '{"theme":"dark","theme":"light"}')
  const publish = (codexVals: object, claudeVals: object) => {
    const body = JSON.stringify({ laptop: { codex: codexVals, claude: claudeVals } })
    apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
  }
  const run = (...args: string[]) => main(["settings", ...args], { env, log() {} })
  const initial = { model: "gpt-5", model_reasoning_effort: "high", model_context_window: 200_000, model_verbosity: "low" }
  publish(initial, { theme: "light" })
  // Duplicate JSON key in Claude settings.json must fail enrollment.
  assert.equal(await run("enable", "laptop"), 2)
  writeFileSync(claude, '{"theme":"dark"}')
  publish(initial, { theme: "dark" })
  assert.equal(await run("enable", "laptop"), 0)
  // No-op check succeeds without modifying files.
  assert.equal(await run("check"), 0)
  assert.equal(readFileSync(codex, "utf8"), toml)
  // Multi-key Codex TOML update preserves CRLF, multiline strings, comments, and [profiles.work].
  publish({ model: "gpt-6", model_reasoning_effort: "medium", model_context_window: 300_000, model_verbosity: "high" }, { theme: "light" })
  assert.equal(await run("apply"), 0)
  assert.equal(
    readFileSync(codex, "utf8"),
    toml
      .replace('"gpt-5" # keep', '"gpt-6" # keep')
      .replace("'high' # keep", '"medium" # keep')
      .replace("200_000 # keep", "300000 # keep")
      .replace('"low" # keep', '"high" # keep'),
  )
  assert.deepEqual(JSON.parse(readFileSync(claude, "utf8")), { theme: "light" })
})

test("routing follows changes to symlinked agent settings", async t => {
  // @ts-expect-error plain JavaScript package
  const { machineSetup } = await import("../cli/src/setup.mjs")
  const { home, store } = temp(t)
  const target = join(home, "settings.json")
  mkdirSync(join(home, ".claude"))
  writeFileSync(target, "{}")
  symlinkSync(target, join(home, ".claude", "settings.json"))
  // Let the cache's timestamp guard settle before the first read.
  await new Promise(resolve => setTimeout(resolve, 50))
  const route = () => machineSetup(store, home, {}, {}).routing.claude
  assert.equal(route(), "default")
  writeFileSync(target, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://localhost:8318" } }))
  assert.equal(route(), "teleproxy")
})

test("syncSettings rejects escaped and nested duplicate JSON keys without mutating local files", async t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const claude = join(home, ".claude/settings.json")
  mkdirSync(dirname(claude), { recursive: true })
  writeFileSync(claude, '{"theme":"dark"}')

  for (const body of [
    '{"laptop":{"claude":{"theme":"dark","th\\u0065me":"light"}}}',
    '{"laptop":{"claude":{"theme":"dark"}},"lap\\u0074op":{"claude":{"theme":"light"}}}',
    '{"laptop":{"claude":{"theme":"dark","__proto__":{},"__proto__":{}}}}',
  ]) {
    apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
    assert.equal(syncSettings(where, config, "enable", "laptop"), "conflict")
    assert.equal(readFileSync(claude, "utf8"), '{"theme":"dark"}')
  }

  // Duplicate escaped key in local Claude settings.json is also rejected.
  apply({ items: [item("script", "agent-settings.json", JSON.stringify({ laptop: { claude: { theme: "dark" } } }))], store: where.store, home })
  writeFileSync(claude, '{"theme":"dark","th\\u0065me":"light"}')
  assert.equal(syncSettings(where, config, "enable", "laptop"), "conflict")
  assert.equal(readFileSync(claude, "utf8"), '{"theme":"dark","th\\u0065me":"light"}')

  // claudePool stays re-exported from setup.mjs for backwards compatibility.
  const filesMod = await import("../cli/src/files.mjs")
  const setupMod = await import("../cli/src/setup.mjs")
  assert.equal(setupMod.claudePool, filesMod.claudePool)
})
})

test("sync accepts either hosted alias without changing the saved destination", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requests.push(url.origin)
    return Response.json({ revision: 1, items: [] })
  })
  const sync = (server: string, id = "ws_demo") => main(["sync", "--workspace", id, "--server", server], { env, log() {} })
  const server = "https://everyplace.dev"
  writeFileSync(paths(env).config, JSON.stringify({ server, workspaceId: "ws_demo", token: "test" }))
  await assert.rejects(sync(server, "ws_other"), /does not match/)
  await assert.rejects(sync(server + ".example"), /does not match/)
  await assert.rejects(sync(server + ":8443"), /does not match/)
  assert.equal(await sync(server), 0)
  assert.deepEqual(requests, [server, server])
})

test("sync acknowledges a disabled skill without its required local files", async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const id = ws!.id
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const run = (...args: string[]) => main(args, { env, log() {} })
  const pairing = pairingRoutes(db)
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const paired = await pairing.route(url, body)
    if (paired) return Response.json(paired)
    assert.equal(url.pathname, "/api/device/sync")
    const machine = await machineFromToken(db, new Headers(init.headers).get("authorization"))
    return Response.json(await deviceSync(db, machine, body))
  })
  pairing.approve("u1", id)
  assert.equal(await run("pair", "--server", "https://everyplace.test"), 0)
  const pdf = await saveItem(db, "u1", id, { kind: "skill", name: "pdf", body: "Requires a helper", source: `file:skillrc-local:${attachmentDigest(["helper.txt"])}` })
  const workspace = () => getWorkspace(db, "u1", id)
  const machineId = (await workspace()).machines[0]!.id
  const target = (agent: "codex" | "claude", enabled: boolean) => setSkillTarget(db, "u1", id, machineId, { itemId: pdf.id, agent, enabled })

  assert.equal(await run("sync"), 2)
  assert.equal((await workspace()).machines[0]!.conflict, true)
  await target("codex", false)
  await target("claude", false)
  await saveItem(db, "u1", id, { kind: "skill", name: "notes", body: "Still enabled" })
  assert.equal(await run("sync"), 0)
  const view = await workspace()
  assert.equal(view.machines[0]!.conflict, false)
  assert.equal(view.machines[0]!.revision, view.revision)
  assert.equal(readFileSync(join(home, ".agents/skills/notes/SKILL.md"), "utf8"), "Still enabled")
  assert.ok(!existsSync(join(home, ".agents/skills/pdf")))
  assert.ok(!existsSync(join(home, ".claude/skills/pdf")))

  await target("codex", true)
  assert.equal(await run("sync"), 2)
  assert.equal((await workspace()).machines[0]!.conflict, true)
  assert.ok(!existsSync(join(home, ".agents/skills/pdf")))
})

test("pair rejects approval for a different profile before saving credentials or syncing", { timeout: 5000 }, async (t) => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data"), PATH: "" }
  const pairing = pairingRoutes(db)
  pairing.approve("u1", ws!.id)
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    return Response.json(await pairing.route(url, JSON.parse(String(init.body))))
  })
  await assert.rejects(main(["pair", "--watch", "--server", "https://example.com", "--profile", "another-profile"], { env, log() {} }), /Remove this computer from Computers/)
  assert.equal(existsSync(join(home, "data", "config.json")), false)
})

test("skills-only pairing stops before sync on a server that ignores the option", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => Response.json(url.pathname === "/api/auth/device/code"
    ? { device_code: "device-secret-1", user_code: "ABCD2345", verification_uri_complete: "https://everyplace.dev/device?user_code=ABCD2345", expires_in: 600, interval: 0 }
    : { token: "old", workspaceId: "ws_one", machineId: "mc_one" }))
  await assert.rejects(main(["pair", "--skills-only"], { env, log() {} }), /did not confirm/)
  assert.equal(fetch.mock.callCount(), 2)
  await assert.rejects(main(["pair", "ABCD-EFGH"], { env }), /takes no code/)
  assert.ok(!existsSync(paths(env).config))
})

test("a late full-scope poll cannot restore a connection after skills-only cleanup", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  const connection = item("connection", "work", "https://work.example/mcp")
  const connections = join(where.store, "connections.json")
  apply({ items: [connection], store: where.store, home })
  assert.match(readFileSync(connections, "utf8"), /work\.example/)

  const old = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const { since } = JSON.parse(String(init.body))
    if (since === 0) {
      started.resolve()
      return old.promise
    }
    return Response.json(since === -1 ? { revision: 2, items: [], skillsOnly: true } : { revision: 2, items: null, skillsOnly: true })
  })
  const poll = (since: number) => syncOnce({ config, where: paths(env), since, applied: since, env, log() {} })
  const late = poll(0)
  await started.promise
  try {
    assert.equal(await poll(-1), 2)
    assert.deepEqual(JSON.parse(readFileSync(connections, "utf8")), [])
  } finally {
    old.resolve(Response.json({ revision: 1, items: [connection] }))
    await late
  }
  assert.equal(await late, -1)
  assert.deepEqual(JSON.parse(readFileSync(connections, "utf8")), [])
})

test("account retry refreshes setup without replacing shared agent files", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, TELEPROXY_POOL_DIR: join(home, "pool") }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }))
  const account = join(env.TELEPROXY_POOL_DIR, "claude", "studio")
  mkdirSync(account, { recursive: true, mode: 0o700 })
  writeFileSync(join(account, "launch.mjs"), "")
  const reports: Record<string, unknown>[] = []
  let attempts = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (String(url).endsWith("/account-selection")) {
      attempts++
      return Response.json({ message: "unknown account" }, { status: 422 })
    }
    reports.push(JSON.parse(String(init.body)))
    return Response.json({ revision: 1, items: reports.length === 1 ? [] : null })
  })
  await assert.rejects(main(["accounts", "use", "claude", "studio"], { env, log() {} }), /unknown account/)
  assert.equal(attempts, 2)
  assert.equal(reports.length, 2)
  for (const report of reports) {
    assert.ok(report.setup)
    assert.equal("agentFiles" in report, false)
  }
  assert.equal(existsSync(join(where.data, "agent-files-sent")), false)
})

test("idle sync polls skip opening sync-revision.db when nothing needs to be applied", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  const revDb = join(where.data, "sync-revision.db")
  let response: Record<string, unknown> = { revision: 3, items: null }
  t.mock.method(globalThis, "fetch", async () => Response.json(response))

  // No items, no doctorId, no modelRules -> never touches sync-revision.db.
  assert.equal(await syncOnce({ config, where, since: 3, applied: 3, env, reportAgentFiles: false, log() {} }), 3)
  assert.equal(existsSync(revDb), false)

  // First poll with modelRules warms lastModelReport and uses sync-revision.db.
  response = { revision: 3, items: null, modelRules: {}, cua: true, services: true }
  assert.equal(await syncOnce({ config, where, since: 3, applied: 3, env, reportAgentFiles: false, log() {} }), 3)
  assert.equal(existsSync(revDb), true)
  for (const marker of ["cua-enabled", "services-enabled"]) assert.ok(readFileSync(join(where.data, marker), "utf8"))
  delete response.cua
  delete response.services

  // Subsequent idle poll with unchanged modelRules skips opening sync-revision.db completely.
  rmSync(revDb, { force: true })
  assert.equal(await syncOnce({ config, where, since: 3, applied: 3, env, reportAgentFiles: false, log() {} }), 3)
  assert.equal(existsSync(revDb), false)
  for (const marker of ["cua-enabled", "services-enabled"]) assert.equal(readFileSync(join(where.data, marker), "utf8"), "")
})

test("idle sync repairs restored Codex helpers only on enrolled computers", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  mkdirSync(join(home, ".codex"))
  const file = join(home, ".codex/config.toml")
  const base = '[mcp_servers.everyplace]\ncommand = "gateway"\n'
  const policy = { apps: false, only: "everyplace", remove: ["node_repl", "cua_repl"] }
  const body = JSON.stringify({ laptop: { codex: {} }, _codexMcp: policy })
  apply({ items: [item("script", "agent-settings.json", body)], store: where.store, home })
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 3, items: null }))
  const poll = () => syncOnce({ config, where, since: 3, applied: 3, env, reportAgentFiles: false, log() {} })
  writeFileSync(file, base)
  await poll()
  assert.equal(readFileSync(file, "utf8"), base)
  assert.equal(await main(["settings", "enable", "laptop"], { env, log() {} }), 0)
  assert.match(readFileSync(file, "utf8"), /\[features\]\napps = false/)
  const restored = base + '[features]\napps = true # keep\n[mcp_servers.node_repl.env]\nX = "y"\n[mcp_servers.cua_repl]\nenabled = false\n'
  writeFileSync(file, restored)
  await poll()
  assert.equal(readFileSync(file, "utf8"), base + "[features]\napps = false # keep\n")
  const backups = join(where.data, "private/settings-backups")
  assert.ok(readdirSync(backups).some(name => readFileSync(join(backups, name), "utf8") === restored))
  for (const unsafe of [restored.replace("everyplace", "other"), restored + "[mcp_servers.extra]\n"]) {
    writeFileSync(file, unsafe)
    await poll()
    assert.equal(readFileSync(file, "utf8"), unsafe)
  }
})

test("a sync poll that got no answer leaves the revision in place, and one that may have applied does not", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  writeFileSync(where.config, JSON.stringify(config))
  const plan = (body: string) => item("skill", "plan", `---\nname: plan\ndescription: Plan.\n---\n${body}`)
  const answers: Array<(init: RequestInit) => Response | Promise<Response>> = []
  const sent: number[] = []
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).since)
    return answers.shift()!(init)
  })
  const poll = (since: number) => syncOnce({ config, where, since, applied: since, env, log() {} })
  const flag = async (since: number, ...next: typeof answers) => {
    answers.push(...next)
    try {
      await poll(since)
    } catch (error: any) {
      return Boolean(error.unapplied)
    }
    throw new Error("The poll should have failed.")
  }
  const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
  const cutOff = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"revision":')); controller.error(new TypeError("terminated")) } }), { headers: { "content-type": "application/json" } })
  const timers = t.mock.timers
  timers.enable({ apis: ["setTimeout"] })

  answers.push(() => Response.json({ revision: 3, items: [plan("Plan.")] }), () => Response.json({ revision: 3 }))
  assert.equal(await poll(-1), 3)

  // No answer, a server error, a cut-off answer and a silent server all happen before anything is applied.
  for (const failure of [() => { throw new TypeError("fetch failed") }, () => Response.json({ message: "boom" }, { status: 500 }), cutOff]) {
    assert.equal(await flag(3, failure), true, String(failure))
  }
  const silent = flag(3, hang)
  await new Promise(resolve => setImmediate(resolve))
  timers.tick(90_000)
  assert.equal(await silent, true)
  timers.reset()

  // A library change made while offline arrives with the next poll, and a lost confirmation asks for a refetch.
  answers.push(() => Response.json({ revision: 4, items: [plan("Plan v2.")] }), () => { throw new TypeError("fetch failed") })
  assert.equal(await flag(3), false)
  assert.match(readFileSync(join(where.store, "skills/plan/SKILL.md"), "utf8"), /Plan v2\./)
})

test("a watcher downloads only the skills that changed and ends with the files a full sync writes", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const id = ws!.id
  const server = await deviceServer(db)
  t.after(() => server.close())
  const skill = (name: string, body = "Original") => ({ kind: "skill" as const, name, body: `---\nname: ${name}\ndescription: ${name}.\n---\n${body}` })
  const saved = Object.fromEntries(await Promise.all(["pdf", "plan", "notes", "old"].map(async name => [name, await saveItem(db, "u1", id, skill(name))])))
  const computer = async () => {
    const { home } = temp(t)
    const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
    server.approve("u1", id)
    assert.equal(await main(["pair", "--server", server.url], { env, log() {} }), 0)
    const where = paths(env)
    const config = JSON.parse(readFileSync(where.config, "utf8"))
    return { home, where, config, env, machineId: config.machineId as string }
  }
  const files = (root: string) => Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.startsWith(".everyplace-manifest"))
    .map(entry => [join(entry.parentPath, entry.name).slice(root.length), readFileSync(join(entry.parentPath, entry.name), "utf8")]))
  const watcher = await computer()
  const answers: any[] = []
  const fetched = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const response = await fetched(url, init)
    if (String(url).endsWith("/api/device/sync")) answers.push(await response.clone().json())
    return response
  })
  const watchCache = {}
  let since = -1
  let applied = -1
  const poll = async () => {
    answers.length = 0
    applied = since = await syncOnce({ ...watcher, since, applied, watchCache, log() {} })
    return answers[0]
  }
  const downloaded = (answer: any) => (answer.items ?? []).filter((entry: any) => !entry.held).map((entry: any) => entry.name)
  const skillFile = (name: string) => join(watcher.where.store, "skills", name, "SKILL.md")

  assert.deepEqual(downloaded(await poll()).sort(), ["notes", "old", "pdf", "plan"])
  await saveItem(db, "u1", id, { ...skill("plan", "Edited"), id: saved.plan!.id, version: 1 })
  assert.deepEqual(downloaded(await poll()), ["plan"])
  assert.match(readFileSync(skillFile("plan"), "utf8"), /Edited$/)
  assert.equal((await poll()).items, null)

  await deleteItem(db, "u1", id, saved.old!.id)
  const reference = await computer()
  for (const { machineId } of [watcher, reference]) await setSkillTarget(db, "u1", id, machineId, { itemId: saved.notes!.id, agent: "codex", enabled: false })
  assert.deepEqual(downloaded(await poll()), [])
  assert.equal(existsSync(skillFile("old")), false)
  await syncOnce({ ...reference, since: -1, applied: -1, log() {} })
  assert.deepEqual(files(watcher.where.store), files(reference.where.store))
  assert.deepEqual(readdirSync(join(watcher.home, ".agents/skills")), readdirSync(join(reference.home, ".agents/skills")))

  // A conflict leaves since at -1, yet the poll sends nothing and applies the list it already holds.
  writeFileSync(skillFile("pdf"), "mine")
  await saveItem(db, "u1", id, { ...skill("pdf", "Theirs"), id: saved.pdf!.id, version: 1 })
  await poll()
  assert.equal(since, -1)
  assert.equal((await poll()).items, null)
  assert.equal(since, -1)
  writeFileSync(skillFile("pdf"), skill("pdf", "Theirs").body)
  assert.equal((await poll()).items, null)
  assert.equal(since, (await getWorkspace(db, "u1", id)).revision)

  // An id the watcher never held means its list is stale: it asks for everything once.
  await saveItem(db, "u1", id, { ...skill("plan", "Again"), id: saved.plan!.id, version: 2 })
  ;(watchCache as any).held.items.shift()
  await poll()
  assert.ok(answers[0].items.some((entry: any) => entry.held))
  assert.deepEqual(downloaded(answers[1]).sort(), ["notes", "pdf", "plan"])
  assert.match(readFileSync(skillFile("plan"), "utf8"), /Again$/)
})

test("conflict steady-state skips redundant apply and second POST until files change, server updates, or fallback expires", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const id = ws!.id
  const server = await deviceServer(db)
  t.after(() => server.close())
  const skill = (name: string, body = "Original") => ({ kind: "skill" as const, name, body: `---\nname: ${name}\ndescription: ${name}.\n---\n${body}` })
  const pdf = await saveItem(db, "u1", id, skill("pdf"))
  const plan = await saveItem(db, "u1", id, skill("plan"))
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  server.approve("u1", id)
  assert.equal(await main(["pair", "--server", server.url], { env, log() {} }), 0)
  const where = paths(env)
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  const revDb = join(where.data, "sync-revision.db")
  const answers: any[] = []
  const fetched = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const response = await fetched(url, init)
    if (String(url).endsWith("/api/device/sync")) answers.push(await response.clone().json())
    return response
  })
  let nowOffset = 0
  const baseNow = performance.now.bind(performance)
  t.mock.method(performance, "now", () => baseNow() + nowOffset)

  const watchCache: Record<string, any> = {}
  let since = -1
  let applied = -1
  const poll = async () => {
    answers.length = 0
    applied = since = await syncOnce({ config, where, since, applied, env, watchCache, log() {} })
    return answers
  }
  const skillFile = (name: string) => join(where.store, "skills", name, "SKILL.md")

  await poll()
  assert.ok(since > 0)

  // Trigger a local SKILL.md conflict and let file timestamps settle.
  writeFileSync(skillFile("pdf"), "local-edit")
  await saveItem(db, "u1", id, { ...skill("pdf", "Remote v2"), id: pdf.id, version: 1 })
  nowOffset += 1000
  await poll()
  assert.equal(since, -1)
  assert.equal(answers.length, 2)

  // Steady-state conflict tick: only 1 HTTP POST and sync-revision.db is never opened.
  rmSync(revDb, { force: true })
  await poll()
  assert.equal(since, -1)
  assert.equal(answers.length, 1)
  assert.equal(existsSync(revDb), false)

  // Instant heal when the user edits the conflicting file back to match.
  writeFileSync(skillFile("pdf"), skill("pdf", "Remote v2").body)
  await poll()
  assert.equal(since, (await getWorkspace(db, "u1", id)).revision)
  assert.equal(answers.length, 2)

  // Trigger another conflict on plan, verify steady-state skip, then heal on file deletion.
  writeFileSync(skillFile("plan"), "local-edit-2")
  await saveItem(db, "u1", id, { ...skill("plan", "Remote v2"), id: plan.id, version: 1 })
  nowOffset += 1000
  await poll()
  assert.equal(since, -1)
  rmSync(revDb, { force: true })
  await poll()
  assert.equal(answers.length, 1)
  assert.equal(existsSync(revDb), false)
  rmSync(skillFile("plan"))
  await poll()
  assert.equal(since, (await getWorkspace(db, "u1", id)).revision)
  assert.equal(answers.length, 2)

  // Trigger conflict again, verify server revision bump and 15-minute fallback both trigger full apply.
  writeFileSync(skillFile("pdf"), "local-edit-3")
  await saveItem(db, "u1", id, { ...skill("pdf", "Remote v3"), id: pdf.id, version: 2 })
  nowOffset += 1000
  await poll()
  assert.equal(since, -1)
  await poll()
  assert.equal(answers.length, 1)

  // Server revision bump invalidates cached conflict immediately.
  await saveItem(db, "u1", id, { ...skill("plan", "Remote v3"), id: plan.id, version: 2 })
  nowOffset += 1000
  await poll()
  assert.equal(since, -1)
  assert.equal(answers.length, 2)

  // 15-minute periodic fallback forces a retry even with no file or server change.
  await poll()
  assert.equal(answers.length, 1)
  nowOffset += 15 * 60_000 + 1000
  await poll()
  assert.equal(since, -1)
  assert.equal(answers.length, 2)

  // Heal pdf conflict, then test settings conflict steady-state skip and instant heal.
  writeFileSync(skillFile("pdf"), skill("pdf", "Remote v3").body)
  await poll()
  assert.equal(since, (await getWorkspace(db, "u1", id)).revision)

  for (const dir of [".claude", ".codex"]) mkdirSync(join(home, dir), { recursive: true })
  const claude = join(home, ".claude/settings.json")
  const codex = join(home, ".codex/config.toml")
  writeFileSync(claude, '{"theme":"dark"}')
  writeFileSync(codex, 'model_reasoning_effort = "high"\n')
  const settingsItem = await saveItem(db, "u1", id, {
    kind: "script",
    name: "agent-settings.json",
    body: JSON.stringify({ laptop: { codex: { model_reasoning_effort: "high" }, claude: { theme: "dark" } } }),
  })
  await poll()
  assert.equal(syncSettings(where, config, "enable", "laptop"), "synced")
  writeFileSync(claude, '{"theme":"auto"}')
  await saveItem(db, "u1", id, {
    id: settingsItem.id,
    version: settingsItem.version,
    kind: "script",
    name: "agent-settings.json",
    body: JSON.stringify({ laptop: { codex: { model_reasoning_effort: "high" }, claude: { theme: "light" } } }),
  })
  nowOffset += 1000
  await poll()
  assert.equal(since, -1)
  rmSync(revDb, { force: true })
  await poll()
  assert.equal(answers.length, 1)
  assert.equal(existsSync(revDb), false)
  writeFileSync(claude, '{"theme":"dark"}')
  await poll()
  assert.equal(since, (await getWorkspace(db, "u1", id)).revision)
  assert.equal(JSON.parse(readFileSync(claude, "utf8")).theme, "light")
})

test("sync skips conflict caching for a rejected sidecar index", async t => {
  const { home } = temp(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const where = paths(env)
  const config = { server: "https://example.test", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const sidecar = join(where.sidecars, "pdf")
  mkdirSync(sidecar, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  symlinkSync(where.config, join(sidecar, ".everyplace-sidecars.json"))
  const items = [{ kind: "skill", name: "pdf", body: "Original" }]
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 1, items }))
  const watchCache: Record<string, unknown> = {}
  const baseNow = performance.now.bind(performance)
  t.mock.method(performance, "now", () => baseNow() + 1000)
  assert.equal(await syncOnce({ config, where, since: -1, applied: -1, env, watchCache, log() {} }), -1)
  assert.equal(watchCache.conflict, undefined)
})

test("syncSettings enforce short-circuits on settled stamps and invalidates immediately on edits", t => {
  const { home } = temp(t)
  const where = paths({ EVERYPLACE_TEST_HOME: home })
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  mkdirSync(join(home, ".codex"), { recursive: true })
  const codex = join(home, ".codex/config.toml")
  const base = '[mcp_servers.everyplace]\ncommand = "gateway"\n[features]\napps = false\n'
  const policy = { apps: false, only: "everyplace", remove: ["node_repl", "cua_repl"] }
  const publish = (historyDays = 365) => apply({
    items: [item("script", "agent-settings.json", JSON.stringify({ laptop: { codex: {} }, _historyDays: historyDays, _codexMcp: policy }))],
    store: where.store,
    home,
  })
  writeFileSync(codex, base)
  publish(365)
  assert.equal(syncSettings(where, config, "enable", "laptop"), "synced")

  let nowOffset = 0
  const baseNow = performance.now.bind(performance)
  t.mock.method(performance, "now", () => baseNow() + nowOffset)

  // Unsettled files right after write must not populate the cache.
  const origRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = function (...args: Parameters<typeof fs.readFileSync>) {
    reads++
    return origRead.apply(this, args)
  } as typeof fs.readFileSync
  syncBuiltinESMExports()
  t.after(() => {
    fs.readFileSync = origRead
    syncBuiltinESMExports()
  })

  reads = 0
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.ok(reads > 0)
  reads = 0
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.ok(reads > 0, "unsettled stamps should not be cached")

  // Once settled, enforce primes the cache and subsequent calls read zero files.
  nowOffset += 1000
  const primeReport: { historyDays?: number } = {}
  assert.equal(syncSettings(where, config, "enforce", undefined, primeReport), "synced")
  assert.equal(primeReport.historyDays, 365)
  reads = 0
  const cachedReport: { historyDays?: number } = {}
  assert.equal(syncSettings(where, config, "enforce", undefined, cachedReport), "synced")
  assert.equal(reads, 0)
  assert.equal(cachedReport.historyDays, 365)

  // Editing config.toml invalidates immediately and repairs the MCP policy.
  writeFileSync(codex, base.replace("apps = false", "apps = true"))
  reads = 0
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.ok(reads > 0)
  assert.match(readFileSync(codex, "utf8"), /apps = false/)

  // Updating agent-settings.json invalidates immediately.
  nowOffset += 1000
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  reads = 0
  assert.equal(syncSettings(where, config, "enforce"), "synced")
  assert.equal(reads, 0)
  publish(180)
  const updatedReport: { historyDays?: number } = {}
  reads = 0
  assert.equal(syncSettings(where, config, "enforce", undefined, updatedReport), "synced")
  assert.ok(reads > 0)
  assert.equal(updatedReport.historyDays, 180)
})
