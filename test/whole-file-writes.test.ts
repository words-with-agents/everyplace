import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { createFile, unfinishedWrites } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { teleproxyService } from "../cli/src/teleproxy-service.mjs"
import { diskFull } from "./disk-full.ts"

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-writes-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("a full disk leaves no half of the service settings for the next install to keep", (t) => {
  const home = folder(t)
  const install = () => teleproxyService("install", { poolDir: join(home, "accounts") }, {
    where: { home }, env: { PATH: "/usr/bin" }, log() {}, platform: "linux", execPath: "/n/node", run: () => ({ status: 0, stdout: "", stderr: "" }),
  })
  const settings = join(home, ".config", "everyplace", "teleproxy-pool.env")
  const restore = diskFull(t)
  assert.throws(install, { code: "ENOSPC" })
  assert.equal(existsSync(settings), false)
  restore()
  install()
  assert.match(readFileSync(settings, "utf8"), /TELEPROXY_CLIENT_TOKEN=[a-f0-9]{64}\n/)
  assert.equal(statSync(settings).mode & 0o777, 0o600)
})

test("creating a file never replaces one that appeared first", (t) => {
  const dir = folder(t)
  const file = join(dir, "notes.txt")
  writeFileSync(file, "mine")
  assert.throws(() => createFile(file, "theirs"), { code: "EEXIST" })
  assert.equal(readFileSync(file, "utf8"), "mine")
  assert.deepEqual(readdirSync(dir), ["notes.txt"])
})

const LEFTOVER = ".everyplace-3f2a9c1e-7b4d-4e8a-9c15-0d6e2f8a1b47"

/** A computer with Claude Code and one synced skill, as a power cut left it: a temporary file in the skill and in Claude's folder. */
function afterPowerCut(t: TestContext) {
  const home = folder(t)
  mkdirSync(join(home, ".claude"))
  const data = join(home, "data")
  const store = join(data, "workspace")
  const sync = (body: string) => apply({ home, store, items: [{ kind: "skill", name: "backup", body }, { kind: "instruction", name: "AGENTS.md", body: "Run tests with fj." }] })
  sync("First version.")
  const skill = join(store, "skills", "backup")
  writeFileSync(join(skill, LEFTOVER), "Second ver")
  writeFileSync(join(home, ".claude", LEFTOVER), "half")
  return { home, data, skill, sync }
}

test("the sync after a power cut removes the half-written files", (t) => {
  const { home, data, skill, sync } = afterPowerCut(t)
  // A full disk cut the first line short.
  writeFileSync(unfinishedWrites(data), `"/gone/fol\n${JSON.stringify(join(skill, LEFTOVER))}\n\n${JSON.stringify(join(home, ".claude", LEFTOVER))}\n`)

  assert.deepEqual(sync("Second version.").conflicts, [])
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "Second version.")
  assert.deepEqual(readdirSync(skill), ["SKILL.md"])
  assert.deepEqual(readdirSync(join(home, ".claude")).filter(name => name.startsWith(".everyplace-")), [])
  assert.equal(existsSync(unfinishedWrites(data)), false)
})

test("a file with a temporary name stays when no sync was cut short there", (t) => {
  const { home, data, skill, sync } = afterPowerCut(t)
  writeFileSync(unfinishedWrites(data), `${JSON.stringify(join(home, ".claude", LEFTOVER))}\n"${skill}`)

  const other = join(home, ".claude", LEFTOVER.replace("3f2a", "1234"))
  writeFileSync(other, "another writer")
  sync("Second version.")
  assert.equal(readFileSync(other, "utf8"), "another writer")
  assert.equal(readFileSync(join(skill, LEFTOVER), "utf8"), "Second ver")
  assert.equal(existsSync(join(home, ".claude", LEFTOVER)), false)
})

test("a sync records each path before creating a temporary file, and forgets them when it ends", (t) => {
  const home = folder(t)
  mkdirSync(join(home, ".claude"))
  const data = join(home, "data")
  const open = fs.openSync
  const opened: string[] = []
  t.mock.method(fs, "openSync", (path: fs.PathLike, ...rest: [fs.OpenMode?, fs.Mode?]) => {
    if (typeof path === "string" && basename(path).startsWith(".everyplace-")) {
      opened.push(dirname(path))
      assert.ok(readFileSync(unfinishedWrites(data), "utf8").split("\n").includes(JSON.stringify(path)), `${dirname(path)} is not listed`)
    }
    return open(path, ...rest)
  })
  syncBuiltinESMExports()
  t.after(() => syncBuiltinESMExports())

  apply({ home, store: join(data, "workspace"), items: [{ kind: "skill", name: "backup", body: "First version." }, { kind: "instruction", name: "AGENTS.md", body: "Run tests with fj." }] })
  assert.ok(opened.includes(join(home, ".claude")) && opened.includes(join(data, "workspace", "skills", "backup")))
  assert.equal(existsSync(unfinishedWrites(data)), false)
})
