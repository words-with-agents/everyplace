import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { createFile } from "../cli/src/files.mjs"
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
