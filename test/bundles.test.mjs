import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { main, paths } from "../cli/src/main.mjs"

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-bundle-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home }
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
  return { home, folder, data, skill, script, run, review }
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

test("only an approved, still-paired computer can restore a pinned private revision over SSH", async t => {
  const { deviceServer, testDb } = await import("./helpers.ts")
  const { claimPairing, createPairing, createWorkspace, removeMachine } = await import("../server/utils/everyplace.ts")
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const server = await deviceServer(db)
  t.after(() => server.close())
  async function paired(workspace = id) {
    const computer = setup(t)
    const pairing = await claimPairing(db, (await createPairing(db, "owner", workspace)).code, "Laptop")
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
  assert.equal(await pending(other), 2)
  await other.run("cancel", "tools")
  assert.ok(!existsSync(join(other.data, "private/bundle-requests/tools")))
  const removed = await paired()
  await authorize(removed)
  await removeMachine(db, "owner", id, removed.machineId)
  assert.equal(await pending(removed), 2)
  assert.ok(!existsSync(removed.skill))
  writeFileSync(join(source.skill, "run"), "changed")
  await assert.rejects(authorize(dest), /changed/)
})
