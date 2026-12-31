import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { registerHooks } from "node:module"
import { dirname, join, relative } from "node:path"
import { test } from "node:test"
import { main, paths } from "../cli/src/main.mjs"
import { releaseFiles } from "../cli/src/skill-files.mjs"

function setup(t, { relativeData = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-bundle-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home }
  if (relativeData) env.EVERYPLACE_HOME = relative(process.cwd(), join(home, "data"))
  const folder = join(home, "notes")
  const skill = join(home, ".agents/skills/notes")
  const data = paths(env).data
  mkdirSync(folder)
  writeFileSync(join(folder, "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nPrivate notes")
  const script = join(folder, "run")
  writeFileSync(script, Buffer.from([0, 255]), { mode: 0o700 })
  async function run(...args) {
    const lines = []
    const result = await main(["bundles", ...args], { env, log: line => lines.push(line) })
    assert.equal(result, 0)
    return lines.join("\n")
  }
  const review = async (...args) => (await run(...args)).match(/--approve ([a-f0-9]{64})/)[1]
  return { home, env, folder, data, skill, script, run, review }
}

test("adoption pins the reviewed contents and modes and leaves the workspace empty", async t => {
  const { folder, data, script, skill, run, review } = setup(t)
  const args = ["adopt", "tools", folder]
  const first = await review(...args)
  assert.ok(!existsSync(data))
  chmodSync(script, 0o600)
  await assert.rejects(run(...args, "--approve", first), /changed/)
  const next = await review(...args)
  writeFileSync(script, Buffer.from([1, 255]))
  await assert.rejects(run(...args, "--approve", next), /changed/)
  chmodSync(script, 0o700)
  await run(...args, "--approve", await review(...args))
  assert.deepEqual(readFileSync(join(skill, "run")), Buffer.from([1, 255]))
  assert.equal(statSync(join(skill, "run")).mode & 0o777, 0o700)
  assert.ok(!existsSync(join(data, "workspace")))
  assert.match(await run("list"), /tools/)
})

test("adoption leaves other managers' files alone and rejects links and secrets", async t => {
  const { home, folder, skill, script, run, review } = setup(t)
  const args = ["adopt", "tools", folder]
  symlinkSync(home, join(folder, "outside"))
  await assert.rejects(run(...args), /regular/)
  rmSync(join(folder, "outside"))
  writeFileSync(script, "Bearer " + "x".repeat(24))
  await assert.rejects(run(...args), /private/)
  writeFileSync(script, "clean")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "mine"), "mine")
  await assert.rejects(run(...args, "--approve", await review(...args)), /occupied/)
  assert.equal(readFileSync(join(skill, "mine"), "utf8"), "mine")
  assert.ok(!existsSync(join(home, ".claude/skills/notes")))
})

test("snapshot preserves an existing installation without linking or copying dependencies", async t => {
  const { home, folder, data, run, review } = setup(t)
  writeFileSync(join(folder, "package.json"), "{}")
  mkdirSync(join(folder, "node_modules"))
  writeFileSync(join(folder, "node_modules", "package"), "dependency")
  const args = ["adopt", "tools", folder, "--snapshot"]
  const approval = await review(...args)
  await assert.rejects(run(...args.slice(0, -1), "--approve", approval), /changed/)
  await run(...args, "--approve", approval)
  assert.ok(!existsSync(join(home, ".agents")))
  const copy = join(data, "private/bundles/tools/current/files/notes")
  assert.equal(readFileSync(join(copy, "package.json"), "utf8"), "{}")
  assert.ok(!existsSync(join(copy, "node_modules")))
})

for (const snapshot of [false, true]) {
  test(`${snapshot ? "snapshot" : "adopt"} accepts a private marker without allowing publication`, async t => {
    const { folder, data, skill, run, review } = setup(t)
    const file = join(folder, "SKILL.md")
    const body = readFileSync(file, "utf8") + "\n<!-- private -->\n"
    const args = ["adopt", "tools", folder, ...(snapshot ? ["--snapshot"] : [])]
    writeFileSync(file, body.replace("name: notes", "name: other"))
    await assert.rejects(run(...args), /same name/)
    writeFileSync(file, body + "Bearer " + "x".repeat(24))
    await assert.rejects(run(...args), /private credentials/)
    writeFileSync(file, body)
    assert.throws(() => releaseFiles({ name: "notes", body, files: {} }), /private content/)
    await run(...args, "--approve", await review(...args))
    const installed = snapshot ? join(data, "private/bundles/tools/current/files/notes") : skill
    assert.equal(readFileSync(join(installed, "SKILL.md"), "utf8"), body)
  })
}

test("migration never exports adopted skills, even without a private marker or sidecars", async t => {
  const { home, env, folder, skill, script, run, review } = setup(t)
  rmSync(script)
  const args = ["adopt", "tools", folder]
  await run(...args, "--approve", await review(...args))
  const publicFile = join(dirname(skill), "public", "SKILL.md")
  mkdirSync(dirname(publicFile))
  writeFileSync(publicFile, "---\nname: public\ndescription: Public notes\n---\nShareable notes")
  for (const migrationEnv of [env, { ...env, EVERYPLACE_HOME: join(home, "another-profile") }]) {
    const out = join(home, "import.json")
    const migrate = (...args) => main(["migrate", ...args, "--out", out], { env: migrationEnv, log: () => {} })
    await assert.rejects(migrate("--skill", "notes"), /private bundle/)
    await assert.rejects(migrate("--skill", "notes", "--with-sidecars"), /private bundle/)
    assert.ok(!existsSync(out))
    assert.equal(await migrate("--all"), 0)
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).map(row => row.name), ["public"])
    rmSync(out)
  }
})

test("adoption links correctly with a relative data directory", async t => {
  const { folder, skill, script, run, review } = setup(t, { relativeData: true })
  const args = ["adopt", "tools", folder]
  await run(...args, "--approve", await review(...args))
  assert.deepEqual(readFileSync(join(skill, "run")), readFileSync(script))
})

test("restore rejects adoption-only options", async t => {
  const { run } = setup(t)
  for (const flags of [["--snapshot"], ["--approve", "digest"]])
    await assert.rejects(run("restore", "tools", "example", "source:revision", ...flags), /only with bundles adopt/)
})

const ticket = machineId => ({ machineId, revision: "a".repeat(64), expires: Date.now() + 60_000, proof: "0".repeat(64) })

test("watch applies and acknowledges workspace updates without waiting for or duplicating a stalled restore", { timeout: 20_000 }, async t => {
  const { home, data, env } = setup(t)
  const pending = join(data, "private/bundle-requests")
  mkdirSync(pending, { recursive: true })
  const machineId = "mc_" + "a".repeat(32)
  writeFileSync(join(data, "config.json"), JSON.stringify({ machineId, server: "https://example.test", token: "token" }))
  writeFileSync(join(pending, "tools"), JSON.stringify({ name: "tools", host: "example", source: machineId, revision: "a".repeat(64), target: machineId }))
  const ssh = join(home, "ssh.mjs")
  const attempts = join(home, "attempts")
  const acknowledged = join(home, "acknowledged")
  const release = join(home, "release")
  writeFileSync(ssh, `import { appendFileSync, existsSync } from "node:fs"
    const first = !existsSync(${JSON.stringify(attempts)})
    const ack = existsSync(${JSON.stringify(acknowledged)})
    appendFileSync(${JSON.stringify(attempts)}, ack ? "after ack\\n" : "before ack\\n")
    if (first && ack) {
      const interval = setInterval(() => {
        if (existsSync(${JSON.stringify(release)})) clearInterval(interval)
      }, 20)
      setTimeout(() => clearInterval(interval), 15_000).unref()
    }
    process.exitCode = 1
  `)
  const old = process.env.EVERYPLACE_SSH
  process.env.EVERYPLACE_SSH = ssh
  t.after(() => {
    if (old === undefined) delete process.env.EVERYPLACE_SSH
    else process.env.EVERYPLACE_SSH = old
  })
  const polls = []
  const item = { id: "workspace.sh", kind: "script", name: "workspace.sh", body: "echo workspace", source: "", version: 1, updatedAt: 0 }
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    if (url.pathname === "/api/device/bundle-ticket") return Response.json(ticket(machineId))
    polls.push(JSON.parse(body))
    if (polls.length === 1) return Response.json({ revision: 1, items: [item] })
    if (polls.length === 2) writeFileSync(acknowledged, "")
    if (polls.length === 3) {
      while (!existsSync(attempts)) await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (polls.length < 4) return Response.json({ revision: 1 })
    writeFileSync(release, "")
    await attemptFinished
    return Response.json({ message: "Pairing removed" }, { status: 401 })
  })
  let finished
  const attemptFinished = new Promise(resolve => { finished = resolve })
  assert.equal(await main(["sync", "--watch", "--interval", "0.05"], { env, minIntervalMs: 50, log(line) {
    if (line.startsWith("Restore pending")) finished()
  } }), 1)
  await attemptFinished
  assert.equal(readFileSync(join(paths(env).store, "scripts", "workspace.sh"), "utf8"), item.body)
  assert.deepEqual(polls.map(({ applied, since }) => [applied, since]), [[-1, -1], [1, 1], [1, 1], [1, 1]])
  assert.equal(readFileSync(attempts, "utf8"), "after ack\n")
})

test("watch cancels a stalled restore and leaves later requests pending when pairing is lost", { timeout: 15_000 }, async t => {
  const { home, data, env } = setup(t)
  const pending = join(data, "private/bundle-requests")
  mkdirSync(pending, { recursive: true })
  const machineId = "mc_" + "a".repeat(32)
  writeFileSync(join(data, "config.json"), JSON.stringify({ machineId, server: "https://example.test", token: "token" }))
  for (const name of ["extras", "tools"])
    writeFileSync(join(pending, name), JSON.stringify({ name, host: "example", source: machineId, revision: "a".repeat(64), target: machineId }))
  const ssh = join(home, "ssh.mjs")
  const attempts = join(home, "attempts")
  const pidFile = join(home, "pid")
  let pid
  t.after(() => {
    if (!pid) return
    try { process.kill(pid) } catch (error) {
      if (error.code !== "ESRCH") throw error
    }
  })
  writeFileSync(ssh, `import { appendFileSync, existsSync, writeFileSync } from "node:fs"
    const first = !existsSync(${JSON.stringify(attempts)})
    appendFileSync(${JSON.stringify(attempts)}, "attempt\\n")
    if (first) {
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      setTimeout(() => {}, 18_000)
    }
    process.exitCode = 1
  `)
  const old = process.env.EVERYPLACE_SSH
  process.env.EVERYPLACE_SSH = ssh
  t.after(() => {
    if (old === undefined) delete process.env.EVERYPLACE_SSH
    else process.env.EVERYPLACE_SSH = old
  })
  let polls = 0
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/api/device/bundle-ticket") return Response.json(ticket(machineId))
    if (++polls === 1) return Response.json({ revision: 1, items: [] })
    if (polls === 2) return Response.json({ revision: 1 })
    while (!existsSync(pidFile)) await new Promise(resolve => setTimeout(resolve, 10))
    return Response.json({ message: "Pairing removed" }, { status: 401 })
  })
  assert.equal(await main(["sync", "--watch", "--interval", "0.05"], { env, minIntervalMs: 50, log() {} }), 1)
  pid = Number(readFileSync(pidFile, "utf8"))
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  pid = undefined
  assert.equal(readFileSync(attempts, "utf8"), "attempt\n")
  assert.ok(existsSync(join(pending, "extras")))
  assert.ok(existsSync(join(pending, "tools")))
})

test("only an approved, still-paired computer can restore a pinned private revision over SSH", async t => {
  const { deviceServer, pairComputer, testDb } = await import("./helpers.ts")
  const { createWorkspace, removeMachine } = await import("../server/utils/everyplace.ts")
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const server = await deviceServer(db)
  t.after(() => server.close())
  async function paired(workspace = id) {
    const computer = setup(t)
    const pairing = await pairComputer(db, "owner", workspace, "Laptop")
    mkdirSync(computer.data, { recursive: true })
    writeFileSync(join(computer.data, "config.json"), JSON.stringify({ ...pairing, server: server.url }))
    return { ...computer, ...pairing }
  }
  const source = await paired()
  const dest = await paired()
  const ssh = join(source.home, "ssh.mjs")
  const cli = new URL("../cli/src/main.mjs", import.meta.url)
  writeFileSync(ssh, `import {main} from "${cli.href}"
    process.exitCode = await main(["bundles","serve"], {env:{EVERYPLACE_TEST_HOME:${JSON.stringify(source.home)}}})
  `)
  const old = process.env.EVERYPLACE_SSH
  process.env.EVERYPLACE_SSH = ssh
  t.after(() => {
    if (old === undefined) delete process.env.EVERYPLACE_SSH
    else process.env.EVERYPLACE_SSH = old
  })
  const args = ["adopt", "tools", source.folder]
  await source.run(...args, "--approve", await source.review(...args))
  const authorize = async peer => (await source.run("allow", "tools", peer.machineId)).split(" ").at(-1)
  const pin = await authorize(dest)
  assert.equal(await dest.run("identity"), dest.machineId)
  const request = ["restore", "tools", "example", pin]
  const pending = peer => main(["bundles", ...request], { env: { EVERYPLACE_TEST_HOME: peer.home }, log() {} })
  await source.run("revoke", "tools", dest.machineId)
  assert.equal(await pending(dest), 2)
  assert.ok(!existsSync(dest.skill))
  await authorize(dest)
  assert.equal(await main(["sync"], { env: { EVERYPLACE_TEST_HOME: dest.home }, log() {} }), 0)
  assert.deepEqual(readFileSync(join(dest.skill, "run")), Buffer.from([0, 255]))
  assert.equal(statSync(join(dest.skill, "run")).mode & 0o777, 0o700)
  const other = await paired((await createWorkspace(db, "owner", "Other")).id)
  await authorize(other)
  await assert.rejects(pending(other), /No computer with that id/)
  await other.run("cancel", "tools")
  assert.ok(!existsSync(join(other.data, "private/bundle-requests/tools")))
  const removed = await paired()
  await authorize(removed)
  await removeMachine(db, "owner", id, removed.machineId)
  await assert.rejects(pending(removed), /Pair it again/)
  assert.ok(!existsSync(removed.skill))
  writeFileSync(join(source.skill, "run"), "changed")
  await assert.rejects(authorize(dest), /changed/)
})

test("tar and tgz import the same binary skills and reject duplicate or escaping paths", async t => {
  const { createTar } = await import("nanotar")
  const { gzipSync } = await import("node:zlib")
  const { home, skill, run, review } = setup(t)
  const archive = join(home, "tools.tar")
  const entry = name => ({ name: name + "/SKILL.md", data: "---\nname: " + name + "\ndescription: Help\n---\nHello" })
  const tar = createTar([entry("notes"), entry("draw"), { name: "draw/run", data: Buffer.from([255, 0]), attrs: { mode: "755" } }])
  const args = ["adopt", "tools", archive]
  writeFileSync(archive, createTar([entry("notes"), entry("notes")]))
  await assert.rejects(run(...args), /duplicate/)
  writeFileSync(archive, createTar([entry("../escape")]))
  await assert.rejects(run(...args), /outside/)
  writeFileSync(archive, tar)
  const pin = await review(...args)
  writeFileSync(archive, gzipSync(tar))
  await run(...args, "--approve", pin)
  assert.ok(existsSync(join(skill, "SKILL.md")))
  const script = join(home, ".agents/skills/draw/run")
  assert.equal(statSync(script).mode & 0o777, 0o711)
  assert.deepEqual(readFileSync(script), Buffer.from([255, 0]))
})

test("update reviews file changes, preserves edits, and rolls back a whole revision", async t => {
  const { folder, skill, script, run, review } = setup(t)
  const adopt = ["adopt", "tools", folder]
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply(...adopt)
  writeFileSync(join(skill, "local"), "extra")
  writeFileSync(join(skill, "run"), "my edit")
  writeFileSync(join(folder, "new"), "vendor")
  const update = ["update", "tools", folder]
  const stale = await review(...update)
  writeFileSync(join(skill, "local"), "edit after review")
  await assert.rejects(run(...update, "--approve", stale), /changed/)
  await apply(...update)
  assert.equal(readFileSync(join(skill, "run"), "utf8"), "my edit")
  assert.equal(readFileSync(join(skill, "new"), "utf8"), "vendor")
  writeFileSync(script, "vendor edit")
  rmSync(join(folder, "new"))
  await assert.rejects(run(...update), /conflict.*notes\/run/i)
  assert.match(await run(...update, "--take", "notes/run"), /remove notes\/new/)
  await apply(...update, "--take", "notes/run")
  assert.equal(readFileSync(join(skill, "run"), "utf8"), "vendor edit")
  assert.ok(!existsSync(join(skill, "new")))
  assert.equal(readFileSync(join(skill, "local"), "utf8"), "edit after review")
  await apply("rollback", "tools")
  assert.equal(readFileSync(join(skill, "run"), "utf8"), "my edit")
  assert.equal(readFileSync(join(skill, "new"), "utf8"), "vendor")
})

test("upgrades preflight the complete collection before adding or dropping skill links", async t => {
  const { folder, home, skill, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply("adopt", "tools", folder)
  const other = join(home, "other")
  mkdirSync(other)
  writeFileSync(join(other, "SKILL.md"), "---\nname: other\ndescription: Help\n---\nHi")
  const link = join(home, ".agents/skills/other")
  mkdirSync(link)
  await assert.rejects(apply("update", "tools", other), /occupied/)
  assert.ok(existsSync(join(skill, "run")))
  rmSync(link, { recursive: true })
  await apply("update", "tools", other)
  assert.ok(!existsSync(skill))
  assert.ok(existsSync(join(link, "SKILL.md")))
  await apply("rollback", "tools")
  assert.ok(existsSync(join(skill, "run")))
  assert.ok(!existsSync(link))
})

test("accepting a removed skill requires choosing what to do with local-only files", async t => {
  const { folder, home, skill, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply("adopt", "tools", folder)
  writeFileSync(join(skill, "attachment"), "local-only")
  const other = join(home, "other")
  mkdirSync(other)
  writeFileSync(join(other, "SKILL.md"), "---\nname: other\ndescription: Help\n---\nHi")
  const update = ["update", "tools", other]
  await assert.rejects(run(...update), /Missing SKILL\.md in notes/)
  assert.match(await run(...update, "--keep", "notes/SKILL.md"), /keep local notes\/attachment/)
  await apply(...update, "--take", "notes/attachment")
  assert.ok(!existsSync(skill))
  assert.ok(existsSync(join(home, ".agents/skills/other/SKILL.md")))
  await apply("rollback", "tools")
  assert.equal(readFileSync(join(skill, "attachment"), "utf8"), "local-only")
})

test("reapplying an unchanged update leaves the last rollback target intact", async t => {
  const { folder, skill, script, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply("adopt", "tools", folder)
  writeFileSync(script, "updated")
  const update = ["update", "tools", folder]
  const pin = await review(...update)
  await run(...update, "--approve", pin)
  const revision = realpathSync(skill)
  assert.match(await run(...update), /unchanged/i)
  assert.match(await run(...update, "--approve", pin), /unchanged/i)
  assert.equal(realpathSync(skill), revision)
  await apply("rollback", "tools")
  assert.deepEqual(readFileSync(join(skill, "run")), Buffer.from([0, 255]))
})

test("rollback recovers a revision with a missing active SKILL.md", async t => {
  const { folder, skill, script, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply("adopt", "tools", folder)
  writeFileSync(script, "updated")
  await apply("update", "tools", folder)
  rmSync(join(skill, "SKILL.md"))
  assert.match(await run("rollback", "tools"), /restore notes\/SKILL\.md/)
  await apply("rollback", "tools")
  assert.ok(existsSync(join(skill, "SKILL.md")))
  assert.deepEqual(readFileSync(join(skill, "run")), Buffer.from([0, 255]))
  await assert.rejects(run("rollback", "tools"), /No previous revision/)
})

test("rollback recovers a linked collection with a missing skill directory", async t => {
  const { folder, home, skill, script, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  const collection = join(home, "collection")
  const other = join(collection, "other")
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, "SKILL.md"), "---\nname: other\ndescription: Help\n---\nHi")
  const notes = join(collection, "notes")
  mkdirSync(notes)
  writeFileSync(join(notes, "SKILL.md"), readFileSync(join(folder, "SKILL.md")))
  const scriptCopy = join(notes, "run")
  writeFileSync(scriptCopy, readFileSync(script))
  await apply("adopt", "tools", collection)
  writeFileSync(scriptCopy, "updated")
  await apply("update", "tools", collection)
  rmSync(realpathSync(skill), { recursive: true })
  assert.ok(existsSync(join(home, ".agents/skills/other/SKILL.md")))
  assert.match(await apply("rollback", "tools"), /restore notes\/SKILL\.md/)
  assert.deepEqual(readFileSync(join(skill, "run")), Buffer.from([0, 255]))
  assert.ok(existsSync(join(home, ".agents/skills/other/SKILL.md")))
  await assert.rejects(run("rollback", "tools"), /No previous revision/)
})

test("archive cache directories are excluded consistently on import and rollback", async t => {
  const { createTar } = await import("nanotar")
  const { data, folder, home, skill, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  const archive = join(home, "notes.tar")
  writeFileSync(archive, createTar([
    { name: "notes/SKILL.md", data: readFileSync(join(folder, "SKILL.md"), "utf8") },
    { name: "notes/lib/__pycache__/cached.pyc", data: "cache" },
  ]))
  await apply("adopt", "tools", archive)
  writeFileSync(join(data, "config.json"), JSON.stringify({ machineId: "mc_source", token: "test" }))
  assert.match(await run("allow", "tools", "mc_dest"), /Approved tools/)
  await apply("update", "tools", folder)
  await apply("rollback", "tools")
  assert.ok(!existsSync(join(skill, "lib/__pycache__")))
  assert.ok(!existsSync(join(skill, "run")))
})

test("keeping a customized snapshot survives a later download and refuses a changed rollback", async t => {
  const { data, folder, home, script, run, review } = setup(t)
  const apply = async (...args) => run(...args, "--approve", await review(...args))
  await apply("adopt", "tools", folder, "--snapshot")
  const dir = join(data, "private/bundles/tools")
  const current = join(dir, "current/files/notes/run")
  const original = realpathSync(current)
  writeFileSync(script, "changed")
  await apply("update", "tools", folder, "--keep", "notes/run")
  const previous = realpathSync(current)
  assert.notEqual(previous, original)
  assert.match(await run("update", "tools", folder), /unchanged/)
  writeFileSync(join(folder, "extra"), "new")
  await apply("update", "tools", folder)
  assert.deepEqual(readFileSync(current), Buffer.from([0, 255]))
  assert.ok(!existsSync(join(home, ".agents")))
  writeFileSync(previous, "unexpected")
  await assert.rejects(run("rollback", "tools"), /previous revision changed/)
})

test("install TOCTOU check rejects byte, mode, added-file and deleted-file changes on current", async t => {
  const { install } = await import("../cli/src/bundles.mjs")
  const { incoming, saved } = await import("../cli/src/bundle-files.mjs")
  const { data, folder, run, review } = setup(t)
  const adopt = ["adopt", "tools", folder, "--snapshot"]
  await run(...adopt, "--approve", await review(...adopt))
  const dir = join(data, "private/bundles/tools")
  const next = incoming(folder)
  const runFile = join(dir, "current/files/notes/run")

  // 1. Modified bytes
  const cur1 = saved(dir)
  writeFileSync(runFile, Buffer.from([9, 9]))
  assert.throws(() => install(dir, next, new Map(), cur1), /changed during review/)
  writeFileSync(runFile, Buffer.from([0, 255]))

  // 2. Modified execute bit
  const cur2 = saved(dir)
  chmodSync(runFile, 0o600)
  assert.throws(() => install(dir, next, new Map(), cur2), /changed during review/)
  chmodSync(runFile, 0o700)

  // 3. Added unexpected file
  const cur3 = saved(dir)
  const extra = join(dir, "current/files/notes/extra")
  writeFileSync(extra, "extra")
  assert.throws(() => install(dir, next, new Map(), cur3), /changed during review/)
  rmSync(extra)

  // 4. Removed file
  const cur4 = saved(dir)
  rmSync(runFile)
  assert.throws(() => install(dir, next, new Map(), cur4), /changed during review/)
  writeFileSync(runFile, Buffer.from([0, 255]), { mode: 0o700 })

  // 5. Unmodified current succeeds
  const cur5 = saved(dir)
  install(dir, next, new Map(), cur5)
})

test("isCanonicalBase64 matches Buffer round-trip across valid and malformed inputs", async () => {
  const { isCanonicalBase64 } = await import("../cli/src/bundle-transfer.mjs")
  const cases = [
    "",
    "AA==",
    "AAE=",
    "AAAA",
    Buffer.from("hello world").toString("base64"),
    Buffer.from([0, 1, 2, 255]).toString("base64"),
    Buffer.from([0, 1, 2, 254, 255]).toString("base64"),
    "AB==", // non-zero 4 trailing padding bits
    "AAB=", // non-zero 2 trailing padding bits
    "AAA ", // trailing space
    " AAAA", // leading space
    "AAAA\n", // trailing newline
    "AA\nAA", // embedded newline
    "AA-_", // base64url chars
    "AAA!", // invalid ASCII
    "AAAé", // non-ASCII
    "A",
    "AA",
    "AAA",
    "AAA==",
    "====",
    "A===",
    "AA=A",
    "A=A=",
  ]
  for (const input of cases) {
    const expected = Buffer.from(input, "base64").toString("base64") === input
    assert.equal(isCanonicalBase64(input), expected, JSON.stringify(input))
  }
  for (const bad of [null, undefined, 123, {}, []]) {
    assert.equal(isCanonicalBase64(bad), false)
  }
})

test("bundle update enforces overlapping paths and skillBudget without triple inspect", async t => {
  const { update } = await import("../cli/src/bundle-update.mjs")
  const { incoming } = await import("../cli/src/bundle-files.mjs")
  const { home, folder } = setup(t)
  writeFileSync(join(folder, "Foo"), "local-upper")
  const current = { ...incoming(folder), upstream: {} }
  const vendor = join(home, "vendor-collision")
  mkdirSync(join(vendor, "notes"), { recursive: true })
  writeFileSync(join(vendor, "notes", "SKILL.md"), readFileSync(join(folder, "SKILL.md")))
  writeFileSync(join(vendor, "notes", "foo"), "vendor-lower")
  assert.throws(() => update(current, vendor, { keep: [], take: [] }, () => {}), /Overlapping bundle paths/)

  // Exceeding skillBudget across kept local + new vendor files still fails.
  const { SKILL_LIMITS } = await import("skillrc/io")
  const half = Math.floor(SKILL_LIMITS.files / 2) + 1
  const bigLocal = join(home, "big-local")
  mkdirSync(join(bigLocal, "notes"), { recursive: true })
  writeFileSync(join(bigLocal, "notes", "SKILL.md"), readFileSync(join(folder, "SKILL.md")))
  for (let i = 0; i < half; i++) writeFileSync(join(bigLocal, "notes", `l${i}.txt`), "a")
  const curBig = { ...incoming(bigLocal), upstream: {} }
  const bigVendor = join(home, "big-vendor")
  mkdirSync(join(bigVendor, "notes"), { recursive: true })
  writeFileSync(join(bigVendor, "notes", "SKILL.md"), readFileSync(join(folder, "SKILL.md")))
  for (let i = 0; i < half; i++) writeFileSync(join(bigVendor, "notes", `v${i}.txt`), "b")
  assert.throws(() => update(curBig, bigVendor, { keep: [], take: [] }, () => {}), /more than \d+ files/)
})

test("retryBundles skips unreachable hosts within a pass and applies per-request backoff", async t => {
  const { retryBundles } = await import("../cli/src/bundle-transfer.mjs")
  const { home, data, env } = setup(t)
  const pending = join(data, "private/bundle-requests")
  mkdirSync(pending, { recursive: true })
  const machineId = "mc_" + "b".repeat(32)
  const config = { machineId, server: "https://example.test", token: "token" }
  writeFileSync(join(data, "config.json"), JSON.stringify(config))
  for (const name of ["alpha", "beta"]) {
    writeFileSync(join(pending, name), JSON.stringify({ name, host: "offline.example", source: machineId, revision: "a".repeat(64), target: machineId }))
  }
  const attempts = join(home, "ssh-attempts")
  const ssh = join(home, "ssh-offline.mjs")
  writeFileSync(ssh, `import { appendFileSync } from "node:fs"
    appendFileSync(${JSON.stringify(attempts)}, "hit\\n")
    process.exitCode = 255
  `)
  const old = process.env.EVERYPLACE_SSH
  process.env.EVERYPLACE_SSH = ssh
  t.after(() => {
    if (old === undefined) delete process.env.EVERYPLACE_SSH
    else process.env.EVERYPLACE_SSH = old
  })
  const backoff = new Map()
  const where = paths(env)
  const io = { log() {}, post: async () => ticket(machineId) }
  await retryBundles(where, config, io, new AbortController().signal, backoff)
  // Second request on the same unreachable host was skipped in the same pass.
  assert.equal(readFileSync(attempts, "utf8"), "hit\n")
  assert.equal(backoff.get("alpha")?.failures, 1)
  // Next pass while alpha is backed off skips alpha; beta tries once and backs off.
  await retryBundles(where, config, io, new AbortController().signal, backoff)
  assert.equal(readFileSync(attempts, "utf8"), "hit\nhit\n")
  assert.equal(backoff.get("beta")?.failures, 1)
  // Immediate third pass skips both because both are in backoff.
  await retryBundles(where, config, io, new AbortController().signal, backoff)
  assert.equal(readFileSync(attempts, "utf8"), "hit\nhit\n")

  writeFileSync(ssh, 'console.log("Login banner")')
  const lines = []
  await retryBundles(where, config, { ...io, log: line => lines.push(line) }, new AbortController().signal)
  assert.match(lines[0], /SSH shell/)
})

test("serve rechecks approval after loading the bundle reader", async t => {
  const { data, folder, run, review } = setup(t)
  const args = ["adopt", "tools", folder]
  await run(...args, "--approve", await review(...args))
  const config = join(data, "config.json")
  const source = "mc_source"
  const machineId = "mc_peer"
  writeFileSync(config, JSON.stringify({ machineId: source, token: "token" }))
  const pin = (await run("allow", "tools", machineId)).split(" ").at(-1)
  const root = join(data, "private/bundles")
  const { transfer } = await import("../cli/src/bundle-transfer.mjs?cold")
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./bundle-files.mjs") rmSync(join(root, "tools/allow", machineId))
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  await assert.rejects(transfer(["serve"], { config }, root, {
    input: [JSON.stringify({ name: "tools", peer: { machineId, revision: pin.split(":")[1] } })],
    output: { write: () => assert.fail("sent revoked bundle") },
    post: async () => ({ machineId, source }),
  }), /Transfer is not approved/)
})

test("saved() uses cryptographic baseline fast-path matching inspect() and falls back on any tampering", async t => {
  const { inspect, saved } = await import("../cli/src/bundle-files.mjs")
  const { home, data, run, review } = setup(t)
  const collection = join(home, "multi")
  mkdirSync(join(collection, "notes/sub"), { recursive: true })
  mkdirSync(join(collection, "extra"), { recursive: true })
  writeFileSync(join(collection, "notes/SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nPrivate notes")
  writeFileSync(join(collection, "notes/run"), Buffer.from([0, 255, 1, 2]), { mode: 0o700 })
  writeFileSync(join(collection, "notes/sub/payload.js"), "const x = \"hello\\\\nworld\";\n".repeat(1000))
  writeFileSync(join(collection, "extra/SKILL.md"), "---\nname: extra\ndescription: Extra\n---\nExtra skill")
  writeFileSync(join(collection, "extra/data.bin"), Buffer.alloc(4096, 0xab))
  const adopt = ["adopt", "tools", collection, "--snapshot"]
  await run(...adopt, "--approve", await review(...adopt))

  const dir = join(data, "private/bundles/tools")
  const filesRoot = join(dir, "current/files")

  // Spy on Buffer.prototype.toString to prove unmodified saved() never UTF-8 decodes file Buffers.
  let utf8BufferDecodes = 0
  const origToString = Buffer.prototype.toString
  t.mock.method(Buffer.prototype, "toString", function (encoding, start, end) {
    if (encoding === "utf8" || encoding === "utf-8") utf8BufferDecodes++
    return origToString.call(this, encoding, start, end)
  })

  const fast = saved(dir)
  assert.equal(utf8BufferDecodes, 0, "unmodified saved() should skip Buffer.toString('utf8') and containsSecret")

  // Compare bit-for-bit against direct inspect() on the same files.
  const full = inspect(fast.files)
  assert.deepEqual(fast.manifest, full.manifest)
  assert.deepEqual(Object.keys(fast.manifest), Object.keys(full.manifest))
  assert.deepEqual(fast.skills, full.skills)
  assert.equal(fast.digest, full.digest)
  assert.deepEqual(fast.files, full.files)

  // Legacy revisions and obsolete validation rules require a fresh scan.
  const historyPath = join(dir, "current/history.json")
  const history = JSON.parse(readFileSync(historyPath, "utf8"))
  for (const version of [undefined, 0]) {
    writeFileSync(historyPath, JSON.stringify({ ...history, validationVersion: version }))
    utf8BufferDecodes = 0
    assert.equal(saved(dir).digest, fast.digest)
    assert.ok(utf8BufferDecodes > 0, "stale validation must trigger full inspection")
  }
  writeFileSync(historyPath, JSON.stringify(history))

  // 1. 1-byte modification falls back to inspect() and updates digest.
  const payloadFile = join(filesRoot, "notes/sub/payload.js")
  const origPayload = readFileSync(payloadFile)
  writeFileSync(payloadFile, Buffer.concat([origPayload.subarray(0, -1), Buffer.from("!")]))
  utf8BufferDecodes = 0
  const modified = saved(dir)
  assert.ok(utf8BufferDecodes > 0, "tampered file must fall back to full inspect()")
  assert.notEqual(modified.digest, fast.digest)

  // 2. Secret injected into a file is caught identically by inspect().
  writeFileSync(payloadFile, "Bearer " + "x".repeat(24))
  assert.throws(() => saved(dir), /Remove private credentials/)
  writeFileSync(payloadFile, origPayload)

  // 3. Execute-bit chmod change falls back to inspect().
  const runFile = join(filesRoot, "notes/run")
  chmodSync(runFile, 0o600)
  utf8BufferDecodes = 0
  const chmodded = saved(dir)
  assert.ok(utf8BufferDecodes > 0, "chmod change must fall back to full inspect()")
  assert.equal(chmodded.manifest["notes/run"][1], 0)
  assert.notEqual(chmodded.digest, fast.digest)
  chmodSync(runFile, 0o700)

  // 4. Added file (including one with a secret) falls back to inspect().
  const addedFile = join(filesRoot, "notes/added.txt")
  writeFileSync(addedFile, "Bearer " + "y".repeat(24))
  assert.throws(() => saved(dir), /Remove private credentials/)
  rmSync(addedFile)

  // 5. Removed file falls back to inspect().
  rmSync(runFile)
  utf8BufferDecodes = 0
  const removed = saved(dir)
  assert.ok(utf8BufferDecodes > 0, "removed file must fall back to full inspect()")
  assert.equal(removed.manifest["notes/run"], undefined)
  writeFileSync(runFile, Buffer.from([0, 255, 1, 2]), { mode: 0o700 })

  // 6. Malformed baseline.json falls back to inspect() cleanly.
  const baselinePath = join(realpathSync(join(dir, "current")), "baseline.json")
  const origBaseline = readFileSync(baselinePath, "utf8")
  writeFileSync(baselinePath, JSON.stringify({ "notes/SKILL.md": ["not-a-sha", 0] }))
  utf8BufferDecodes = 0
  const malformed = saved(dir)
  assert.ok(utf8BufferDecodes > 0, "malformed baseline.json must fall back to full inspect()")
  assert.equal(malformed.digest, fast.digest)
  writeFileSync(baselinePath, origBaseline)
})
