import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspace, saveItem } from "../server/utils/everyplace.ts"
import { githubSkill } from "../server/utils/github-skill.ts"
import { LIMITS } from "../shared/skill-import.ts"
import { testDb } from "./helpers.ts"

test("the editor publishes the reviewed skill directly or on a separate pull request branch", async t => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const skill = { kind: "skill" as const, name: "workspace-notes", body: "---\nname: notes\ndescription: Summarize notes\n---\nAñade un resumen.\n", source: "github:team/tools/skills/notes#dev/notes" }
  const item = await saveItem(db, "owner", id, skill)
  const root = "https://api.github.com/repos/team/tools"
  const file = "/contents/skills/notes/SKILL.md"
  const branch = "dev/notes"
  const sha = "a".repeat(40)
  let scope = "user:email"
  let permissions: { push: boolean } | undefined = { push: true }
  const commitUrl = "https://github.com/team/tools/commit/abc"
  const pullUrl = "https://github.com/team/tools/pull/42"
  const message = "feat(skills): update workspace-notes"
  let rejectPull = false
  const updates: unknown[] = []
  const branches: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer example")
    if (url === root) return Response.json({ default_branch: "main", private: false, permissions }, { headers: { "x-oauth-scopes": scope } })
    if (url === root + "/branches/dev%2Fnotes") return Response.json({ name: branch, commit: { sha } })
    if ([file, "/contents/SKILL.md"].some(path => url === root + path + "?ref=" + sha))
      return Response.json({ type: "file", size: 3, encoding: "base64", content: "b2xk" })
    assert.equal(init.method, "POST")
    const data = JSON.parse(String(init.body))
    if (url === root + "/git/refs") {
      branches.push(data.ref.slice("refs/heads/".length))
      updates.push(data)
      return Response.json(data)
    }
    if (url === "https://api.github.com/graphql") {
      updates.push(data.variables.input)
      const commit = { oid: "abc", message, url: commitUrl, parents: { nodes: [{ oid: sha }] } }
      return Response.json({ data: { createCommitOnBranch: { commit } } })
    }
    assert.equal(url, root + "/pulls")
    updates.push(data)
    if (rejectPull) return Response.json({ message: "Declined" }, { status: 422 })
    return Response.json({ number: 42, html_url: pullUrl, title: message, state: "open" })
  })
  const compare = (push?: { mode: "direct" | "pull-request"; branch: string; sha: string }) =>
    githubSkill(db, "owner", id, item.id, { version: 1, push }, "example")
  const direct = { mode: "direct", branch, sha } as const
  const pull = { mode: "pull-request", branch, sha } as const
  const review = { state: "review", repo: "team/tools", path: "skills/notes/SKILL.md", branch, sha, body: "old", private: false }
  assert.deepEqual(await compare(), { ...review, access: "authorize" })
  await assert.rejects(compare(direct), /write access/)
  scope = "read:user, public_repo"
  for (const readOnly of [{ push: false }, undefined]) {
    permissions = readOnly
    assert.deepEqual(await compare(), { ...review, access: "read" })
    await assert.rejects(compare(direct), /write access/)
    await assert.rejects(compare(pull), /write access/)
  }
  permissions = { push: true }
  assert.deepEqual(await compare(), { ...review, access: "write" })
  await assert.rejects(compare({ ...direct, branch: "main" }), /branch changed/)
  await assert.rejects(compare({ ...pull, sha: "b".repeat(40) }), /GitHub changed/)
  await assert.rejects(githubSkill(db, "other", id, item.id, { version: 1 }, "example"), /No workspace/)
  assert.deepEqual(updates, [])
  const commit = (branchName: string, path = review.path) => ({
    branch: { repositoryNameWithOwner: "team/tools", branchName },
    expectedHeadOid: sha, message: { headline: message },
    fileChanges: { additions: [{ path, contents: Buffer.from(skill.body).toString("base64") }], deletions: [] },
  })
  assert.deepEqual(await compare(direct), { state: "pushed", url: commitUrl })
  assert.deepEqual(updates.splice(0), [commit(branch)])
  assert.deepEqual(await compare(pull), { state: "pull-request", url: pullUrl })
  const head = branches[0]!
  assert.match(head, /^everyplace\/workspace-notes-/)
  assert.deepEqual(updates.splice(0), [{ ref: "refs/heads/" + head, sha }, commit(head), { title: message, head, base: branch }])

  rejectPull = true
  const partial = await compare(pull)
  const retry = branches[1]!
  assert.notEqual(retry, head)
  assert.deepEqual(partial, {
    state: "branch-created", head: retry,
    url: `https://github.com/team/tools/compare/dev%2Fnotes...${encodeURIComponent(retry)}?expand=1`,
  })
  assert.deepEqual(updates.splice(0), [{ ref: "refs/heads/" + retry, sha }, commit(retry), { title: message, head: retry, base: branch }])
  const oversized = await saveItem(db, "owner", id, { ...skill, id: item.id, version: 1, body: "é".repeat(LIMITS.skillFile / 2 + 1) })
  await assert.rejects(compare(direct), /saved skill changed/)
  await assert.rejects(githubSkill(db, "owner", id, item.id, { version: oversized.version, push: pull }, "example"), { status: 422 })
  const draft = await saveItem(db, "owner", id, { ...skill, id: item.id, version: oversized.version, body: "Añade un resumen.\n" })
  const sync = (push?: typeof direct | typeof pull) => githubSkill(db, "owner", id, item.id, { version: draft.version, push }, "example")
  assert.equal((await sync()).state, "review")
  for (const push of [direct, pull]) await assert.rejects(sync(push), { status: 422, message: /frontmatter/ })

  const renamedBody = skill.body.replace("name: notes", `name: ${skill.name}`)
  const renamed = await saveItem(db, "owner", id, { ...skill, id: item.id, version: draft.version, body: renamedBody })
  const publish = (version: number, push?: typeof direct | typeof pull) =>
    githubSkill(db, "owner", id, item.id, { version, push }, "example")
  assert.deepEqual(await publish(renamed.version), { ...review, access: "write" })
  for (const push of [direct, pull])
    await assert.rejects(publish(renamed.version, push), { status: 422, message: /folder and SKILL.md must have the same name/ })
  assert.deepEqual(updates, [])
  assert.deepEqual(branches, [head, retry])

  const rootSkill = await saveItem(db, "owner", id, {
    ...skill, id: item.id, version: renamed.version, source: "github:team/tools#dev/notes",
  })
  assert.deepEqual(await publish(rootSkill.version, direct), { state: "pushed", url: commitUrl })
  assert.deepEqual(updates, [commit(branch, "SKILL.md")])
})
