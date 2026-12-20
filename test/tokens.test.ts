import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { bearerToken, sha256, timingEqual } from "../server/utils/tokens.ts"

test("sha256 matches the hex digest stored for tokens", async () => {
  assert.equal(await sha256("lo_abc"), createHash("sha256").update("lo_abc").digest("hex"))
})

test("bearerToken reads only a header that matches the pattern", () => {
  const pattern = /^Bearer (ep_[a-f0-9-]+)$/i
  assert.equal(bearerToken("Bearer ep_ab-12", pattern), "ep_ab-12")
  assert.equal(bearerToken("bearer ep_ab-12", pattern), "ep_ab-12")
  assert.equal(bearerToken("Bearer lo_ab", pattern), undefined)
  assert.equal(bearerToken(null, pattern), undefined)
  assert.equal(bearerToken(undefined, pattern), undefined)
})

test("timingEqual compares whole strings", () => {
  assert.equal(timingEqual("abc", "abc"), true)
  assert.equal(timingEqual("abc", "abd"), false)
  assert.equal(timingEqual("abc", "abcd"), false)
})
