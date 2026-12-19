import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { remoteSlug } from "../cli/src/projects.mjs"
import { getWorkspace, saveItem, setSkillProjects } from "../server/utils/everyplace.ts"
import { privateWorkspaces, testDb } from "./helpers.ts"

const skill = (name: string, extra = {}) => ({ id: name, kind: "skill", name, body: name, source: "", version: 1, updatedAt: 0, ...extra })
const repo = (t: TestContext, root: string, name: string, remote: string) => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  execFileSync("git", ["init", "-q", dir])
  execFileSync("git", ["-C", dir, "remote", "add", "origin", remote])
  return dir
}

test("a skill limited to a repository links only into folders with that origin", (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const store = join(root, "store")
  const mine = repo(t, root, "mine", "git@github.com:Onmax/Everyplace.git")
  const other = repo(t, root, "other", "https://github.com/someone/else.git")
  assert.equal(remoteSlug(mine), "onmax/everyplace")
  const items = [skill("everywhere"), skill("scoped", { projects: ["onmax/everyplace"] })]
  const run = () => apply({ items, store, home, skillProjects: [mine, other] })
  run()
  assert.ok(existsSync(join(home, ".claude", "skills", "everywhere")))
  assert.ok(!existsSync(join(home, ".claude", "skills", "scoped")), "not in the user's own folder")
  assert.ok(existsSync(join(mine, ".claude", "skills", "scoped")))
  assert.ok(existsSync(join(mine, ".agents", "skills", "scoped")))
  assert.ok(!existsSync(join(other, ".claude", "skills", "scoped")))
  assert.ok(!existsSync(join(mine, ".claude", "skills", "everywhere")))
  items[1] = skill("scoped")
  run()
  assert.ok(existsSync(join(home, ".claude", "skills", "scoped")), "goes global when the limit is removed")
  assert.ok(!existsSync(join(mine, ".claude", "skills", "scoped")), "the project link is removed")
})

test("a skill's projects are saved lowercase, sent to computers and cleared when empty", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const { id: itemId } = await saveItem(db, "owner", ws!.id, { kind: "skill", name: "scoped", body: "x" })
  await setSkillProjects(db, "owner", ws!.id, { itemId, projects: ["Onmax/Everyplace", "onmax/everyplace", "a/b"] })
  assert.deepEqual((await getWorkspace(db, "owner", ws!.id)).items[0]?.projects, ["a/b", "onmax/everyplace"])
  await setSkillProjects(db, "owner", ws!.id, { itemId, projects: [] })
  assert.equal((await getWorkspace(db, "owner", ws!.id)).items[0]?.projects, undefined)
  await assert.rejects(setSkillProjects(db, "stranger", ws!.id, { itemId, projects: [] }), { status: 404 })
})
