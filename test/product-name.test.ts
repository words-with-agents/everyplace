import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { test } from "node:test"

const root = new URL("..", import.meta.url)
// Spelled as a pattern so this file does not match itself.
const codename = "load[o]ut"

test("the repository never uses the old code name", () => {
  const grep = spawnSync("git", ["grep", "-i", "-n", "-e", codename], { cwd: root, encoding: "utf8" })
  assert.equal(grep.status, 1, grep.stdout || grep.stderr)
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
  assert.doesNotMatch(files, new RegExp(codename, "i"))
})
