import { strict as assert } from "node:assert"
import { test } from "node:test"
import { hasNewRelease, releases } from "../app/utils/releases.ts"

test("new releases sort numerically and a rollback doesn't announce an old release", () => {
  assert.ok(hasNewRelease("0.9.9", "0.10.0"))
  assert.ok(!hasNewRelease("0.10.0", "0.10.0"))
  assert.ok(!hasNewRelease("0.10.0", "0.9.9"))
})

test("the changelog starts with the latest release and has dated, readable notes", () => {
  for (const [i, entry] of releases.entries()) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/)
    assert.equal(new Date(entry.date).toISOString().slice(0, 10), entry.date)
    assert.ok(entry.title.trim() && entry.changes.length && entry.changes.every(line => line.trim()))
    const newer = releases[i - 1]
    if (newer) assert.ok(hasNewRelease(entry.version, newer.version))
  }
})
