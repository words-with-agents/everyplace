import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { skills } from "../cli/src/skills.mjs"

const server = "https://example.test"

function paired(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "profile-flag-"))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  writeFileSync(join(data, "config.json"), JSON.stringify({ server, workspaceId: "studio", machineId: "test", token: "fake" }))
  const env = { EVERYPLACE_TEST_HOME: data, EVERYPLACE_HOME: data }
  const run = (...args: string[]) => main(["decisions", ...args], { env, log() {} })
  return { data, env, run }
}

test("--profile names the paired profile and --workspace still works", async t => {
  const { run } = paired(t)
  assert.equal(await run("--profile", "studio", "--server", server), 0)
  assert.equal(await run("--workspace", "studio", "--server", server), 0)
  await assert.rejects(run("--profile", "other", "--server", server), /does not match this profile/)
  await assert.rejects(run("--profile", "studio"), /Use both --profile and --server/)
})

test("--profile and --workspace together, or --profile twice, fail", async t => {
  const { run } = paired(t)
  await assert.rejects(run("--profile", "studio", "--workspace", "studio", "--server", server), /without --workspace/)
  await assert.rejects(run("--profile", "studio", "--profile", "studio", "--server", server), /once/)
})

test("skills take --profile or --workspace, not both", async () => {
  const paths: string[] = []
  const post = async (_server: URL, path: string) => (paths.push(path), { skills: [], invitations: [], machines: [] })
  const call = (...flags: string[]) => skills(["list", ...flags], { command: "skills", env: { EVERYPLACE_SKILLS_TOKEN: "tok" }, log() {}, post })
  await call("--profile", "ws_one")
  await call("--workspace", "ws_one")
  assert.deepEqual(paths, ["/api/workspaces/ws_one/skills", "/api/workspaces/ws_one/skills"])
  await assert.rejects(call("--profile", "ws_one", "--workspace", "ws_one"), /not both/)
  await assert.rejects(call("--profile", "nope"), /Set --profile to the profile id/)
})

test("--profile and --profiles stay migrate-only names for an Executor profile", async t => {
  const { env } = paired(t)
  await assert.rejects(main(["sync", "--profiles", "p.json"], { env, log() {} }), /only to everyplace migrate/)
  await assert.rejects(main(["migrate", "--profile", "Work"], { env, log() {} }), /together, once each/)
})
