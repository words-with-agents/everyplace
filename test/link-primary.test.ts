import assert from "node:assert/strict"
import { test } from "node:test"
import { matchPrimary } from "../app/utils/link-primary.ts"

const m = (id: string, open: boolean, reported: string | null | undefined) => ({ id, open, reported })

test("the primary is the open connection whose machine id matches", () => {
  assert.deepEqual(matchPrimary(null, true, [m("a", true, "x")]), { status: "no-primary", linkId: null })
  assert.equal(matchPrimary("x", false, []).status, "connecting")
  assert.equal(matchPrimary("x", true, []).status, "not-paired")
  assert.deepEqual(matchPrimary("x", true, [m("a", true, "y"), m("b", true, "x")]), { status: "ready", linkId: "b" })
  assert.equal(matchPrimary("x", true, [m("b", false, "x")]).status, "connecting")
  assert.equal(matchPrimary("x", true, [m("a", true, "y"), m("b", true, undefined)]).status, "connecting")
  assert.equal(matchPrimary("x", true, [m("a", false, "y")]).status, "connecting")
  assert.equal(matchPrimary("x", true, [m("a", true, "y"), m("b", true, null)]).status, "wrong-machine")
})
