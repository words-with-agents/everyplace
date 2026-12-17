import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { hasT3, readT3 } from "@everyplace/t3-threads"
import { parseThread, threadLink } from "@everyplace/t3-threads/links"

test("scope and literal percent escapes survive a round trip", () => {
  for (const ref of [{ threadId: "mcp%3Aa" }, { environmentId: "work:1", threadId: "mcp:a/b%3A" }]) {
    assert.deepEqual(parseThread(threadLink(ref)), ref)
  }
  assert.deepEqual(parseThread("t3-thread://v2/env/mcp%3Aabc"), { environmentId: "env", threadId: "mcp:abc" })
  for (const id of ["t3:", "t3-thread://v2/env/%ff", "t3-thread://v2/env/%0A", "t3-thread://v2/%/id", "t3:--help", "t3-thread://v2/env/%2D-help"]) assert.equal(parseThread(id), null)
})

test("reads never create a missing T3 database", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  assert.throws(() => readT3(dir, "SELECT 1"), { code: "ERR_SQLITE_ERROR" })
  assert.equal(hasT3(dir), false)
})
