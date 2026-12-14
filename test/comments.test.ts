import assert from "node:assert/strict"
import { test } from "node:test"
import { comments } from "../server/comments.ts"

test("the Comments toolbar honors Site Access roles on workspace pages", async () => {
  const subject = { kind: "page", id: "/computers" }
  const user = { id: "member", role: "console,comments-read,comments-write" }
  assert.equal(await comments.can({ user, subject, action: "read" }), true)
  assert.equal(await comments.can({ user, subject, action: "write" }), true)
  assert.equal(await comments.can({ user, subject, action: "delete" }), false)
})

test("feedback stays private to authorized reviewers", async () => {
  const subject = { kind: "page", id: "/" }
  assert.equal(await comments.can({ subject, user: null, action: "read" }), false)
  assert.equal(await comments.can({ subject, user: { id: "user" }, action: "read" }), false)
  assert.equal(await comments.can({ subject, user: null, action: "read", console: true }), true)
})
