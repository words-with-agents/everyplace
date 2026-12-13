import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspace, saveItem } from "../server/utils/everyplace.ts"
import { githubSkill } from "../server/utils/github-skill.ts"
import { LIMITS } from "../shared/skill-import.ts"
import { testDb } from "./helpers.ts"

test("the editor compares the saved GitHub file and only pushes the reviewed version", async t => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const skill = { kind: "skill" as const, name: "notes", body: "Añade un resumen.\n", source: "github:team/tools/skills/notes#dev/notes" }
  const item = await saveItem(db, "owner", id, skill)
  const root = "https://api.github.com/repos/team/tools"
  const file = "/contents/skills/notes/SKILL.md"
  const branch = "dev/notes"
  const sha = "a".repeat(40)
  let scope = "user:email"
  let permissions: { push: boolean } | undefined = { push: true }
  const updates: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer example")
    if (url === root) return Response.json({ default_branch: "main", private: false, permissions }, { headers: { "x-oauth-scopes": scope } })
    if (url === root + "/branches/dev%2Fnotes") return Response.json({ name: branch })
    if (url === root + file + "?ref=dev%2Fnotes")
      return Response.json({ type: "file", size: 3, sha, encoding: "base64", content: "b2xk" })
    assert.equal(url, root + file)
    assert.equal(init.method, "PUT")
    updates.push(JSON.parse(String(init.body)))
    return Response.json({ commit: { sha: "abc" } })
  })
  const compare = (push?: { branch: string; sha: string }) => githubSkill(db, "owner", id, item.id, { version: 1, push }, "example")
  const review = { state: "review", repo: "team/tools", path: "skills/notes/SKILL.md", branch, sha, body: "old", private: false }
  assert.deepEqual(await compare(), { ...review, access: "authorize" })
  await assert.rejects(compare({ branch, sha }), /write access/)
  scope = "read:user, public_repo"
  for (const readOnly of [{ push: false }, undefined]) {
    permissions = readOnly
    assert.deepEqual(await compare(), { ...review, access: "read" })
    await assert.rejects(compare({ branch, sha }), /write access/)
  }
  permissions = { push: true }
  assert.deepEqual(await compare(), { ...review, access: "write" })
  await assert.rejects(compare({ branch: "main", sha }), /branch changed/)
  await assert.rejects(compare({ branch, sha: "b".repeat(40) }), /GitHub changed/)
  await assert.rejects(githubSkill(db, "other", id, item.id, { version: 1 }, "example"), /No workspace/)
  assert.deepEqual(updates, [])
  assert.deepEqual(await compare({ branch, sha }), { state: "pushed", url: "https://github.com/team/tools/commit/abc" })
  const oversized = await saveItem(db, "owner", id, { ...skill, id: item.id, version: 1, body: "é".repeat(LIMITS.skillFile / 2 + 1) })
  await assert.rejects(compare({ branch, sha }), /saved skill changed/)
  await assert.rejects(githubSkill(db, "owner", id, item.id, { version: oversized.version, push: { branch, sha } }, "example"), { status: 422 })
  assert.deepEqual(updates, [{ branch, sha, message: "feat(skills): update notes", content: Buffer.from(skill.body).toString("base64") }])
})
