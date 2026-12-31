import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { promisify } from "node:util"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { releaseFiles } from "../cli/src/skill-files.mjs"
import { user } from "../server/databases/default/auth.ts"
import { initializeWorkspaces } from "../server/utils/everyplace.ts"
import { parse } from "valibot"
import { skillToken } from "../server/utils/skill-access.ts"
import { folderSkill } from "../server/utils/skill-catalog.ts"
import { SkillActionBody } from "../server/utils/skill-actions.ts"
import { skillRequest, skillTokenRequest } from "../server/utils/skill-library.ts"
import { deviceServer, testDb, testKeys } from "./helpers.ts"

const body = "---\nname: review\ndescription: Review a change\n---\nCheck references/list.md"

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "shared-skills-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = join(home, "store")
  const sync = (files: Record<string, string>, version = 1) =>
    apply({ home, store, items: [{ kind: "skill", name: "review", body: body + version, files }] })
  return { home, store, sync }
}

test("sync applies a full revision, keeps a local edit together with its original instructions and removes managed links on revocation", t => {
  const { home, store, sync } = setup(t)
  const linked = join(home, ".agents", "skills", "review")
  const ref = join(linked, "references/list.md")
  const script = join(linked, "scripts/check.sh")
  const instructions = join(linked, "SKILL.md")
  sync({ "references/list.md": "one", "scripts/check.sh": "exit 1" })
  assert.equal(readFileSync(ref, "utf8"), "one")
  assert.equal(statSync(script).mode & 0o111, 0)
  sync({ "references/list.md": "two" }, 2)
  assert.equal(readFileSync(ref, "utf8"), "two")
  assert.equal(existsSync(script), false)
  writeFileSync(ref, "local edit")
  assert.equal(sync({ "references/list.md": "three" }, 3).conflicts.length, 1)
  assert.equal(readFileSync(instructions, "utf8"), body + "2")
  apply({ home, store, items: [] })
  assert.equal(existsSync(linked), false)
  assert.equal(readFileSync(join(store, "skills/review/references/list.md"), "utf8"), "local edit")
})

test("sync rejects invalid attachment paths before touching the installed revision", t => {
  const { home, sync } = setup(t)
  sync({ "references/list.md": "old" })
  for (const name of ["../out", "/file", "refs\\file", ".env", "SKILL.md", "node_modules/file", "test/SKILL.md", "refs/../bad"]) {
    assert.throws(() => sync({ [name]: "bad" }, 2), /Invalid skill file/)
  }
  const invalid: Record<string, string>[] = [
    { "refs": "a", "refs/item": "b" },
    { "refs/item": "a", "Refs": "b" },
    { "Name": "a", "name": "b" },
    { "bad": "a\0b" },
    { "Refs/one": "a", "refs/two": "b" },
    { "notes/café/one": "a", "notes/cafe\u0301/two": "b" },
  ]
  for (const files of invalid) {
    assert.throws(() => sync(files, 2), /Invalid skill file/)
  }
  assert.equal(readFileSync(join(home, ".agents/skills/review/SKILL.md"), "utf8"), body + "1")
})

test("sync preserves a published folder and defers validation while all destinations are disabled", t => {
  const { home, store, sync } = setup(t)
  sync({ "references/list.md": "old" })
  const invalid = { kind: "skill", name: "review", body, files: { "../outside": "invalid" } }
  apply({ home, store, items: [{ ...invalid, disabledAgents: ["codex", "claude"] }] })
  assert.equal(existsSync(join(home, ".agents/skills/review")), false)
  assert.equal(existsSync(join(home, ".claude/skills/review")), false)
  assert.equal(readFileSync(join(store, "skills/review/references/list.md"), "utf8"), "old")
  assert.throws(() => apply({ home, store, items: [{ ...invalid, disabledAgents: ["claude"] }] }), /Invalid skill file/)
})

async function cliUsers(t: TestContext) {
  const db = testDb()
  const server = await deviceServer(db)
  t.after(async () => { await server.close() })
  const fetchDevice = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.origin === server.url) return fetchDevice(url, init)
    const token = await skillToken(db, testKeys(db), new Headers(init.headers).get("authorization"))
    assert.equal(token.itemId, null)
    assert.equal(url.href, `https://skills.example.org/api/workspaces/${token.workspaceId}/skills`)
    assert.equal(init.redirect, "error")
    const input = parse(SkillActionBody, JSON.parse(String(init.body)))
    return Response.json(await skillRequest(db, token.userId, token.workspaceId, input))
  })
  return async (id: string) => {
    const { home } = setup(t)
    await db.insert(user).values({ id, name: id, email: id + "@example.org", emailVerified: true })
    const [workspace] = await initializeWorkspaces(db, id)
    const issued = await skillTokenRequest(db, testKeys(db), id, workspace!.id, { action: "token" })
    assert.ok("token" in issued)
    const env = {
      EVERYPLACE_TEST_HOME: home,
      EVERYPLACE_HOME: join(home, "data"),
      EVERYPLACE_WORKSPACE: workspace!.id,
      EVERYPLACE_SERVER: "https://skills.example.org",
      EVERYPLACE_SKILLS_TOKEN: issued.token,
    }
    const lines: string[] = []
    const run = async (...argv: string[]) => {
      const code = await main(["skills", ...argv, "--json"], { env, log: (line: string) => lines.push(line) })
      assert.equal(code, 0)
      return JSON.parse(lines.pop()!)
    }
    async function pair() {
      server.approve(id, workspace!.id)
      assert.equal(await main(["pair", "--server", server.url], { env, log: () => {} }), 0)
    }
    const sync = () => main(["sync"], { env, log: () => {} })
    return { env, home, run, pair, sync }
  }
}

function folder(home: string) {
  const dir = join(home, "review")
  mkdirSync(join(dir, "references"), { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), body)
  writeFileSync(join(dir, "references/list.md"), "revision one")
  return dir
}

test("the CLI previews a folder offline, publishes it and checks out an exact revision without replacing files", async t => {
  const account = await cliUsers(t)
  const { home, run, env } = await account("author")
  const dir = folder(home)
  const token = env.EVERYPLACE_SKILLS_TOKEN
  env.EVERYPLACE_SKILLS_TOKEN = ""
  const preview = await run("publish", dir)
  assert.equal(preview.preview, true)
  assert.deepEqual(preview.files, { "references/list.md": "revision one" })
  await assert.rejects(run("publish", dir, "--yes"), /EVERYPLACE_SKILLS_TOKEN/)
  env.EVERYPLACE_SKILLS_TOKEN = token
  const { itemId } = await run("publish", dir, "--yes")
  writeFileSync(join(dir, "references/list.md"), "revision two")
  await run("publish", dir, itemId, "--version", "1", "--yes")
  const lines: string[] = []
  const log = (line: string) => lines.push(line)
  await main(["skills", "list"], { env, log })
  assert.equal(lines[0], `${itemId}  review v2 · owner`)
  await main(["skills", "show", itemId], { env, log })
  assert.ok(lines.includes("History  v2  v1"))
  assert.ok(lines.includes("\nreferences/list.md\nrevision two"))
  const checkout = join(home, "checkout")
  await run("show", itemId, "--version", "1", "--out", checkout)
  assert.equal(readFileSync(join(checkout, "references/list.md"), "utf8"), "revision one")
  await assert.rejects(run("show", itemId, "--out", checkout), { code: "EEXIST" })
})

test("choose one destination, propose, approve, follow, pin, revoke and sync the team skill", async t => {
  const account = await cliUsers(t)
  const owner = await account("owner")
  const guest = await account("guest")
  await guest.pair()
  const { itemId } = await owner.run("publish", folder(owner.home), "--yes")
  await owner.run("share", itemId, "guest@example.org", "propose", "--yes")
  const { invitations, machines } = await guest.run("list")
  const invitation = invitations[0].id
  const lines: string[] = []
  const output = { env: guest.env, log: (line: string) => lines.push(line) }
  await main(["skills", "list"], output)
  assert.ok(lines.includes(`${invitation}  Invitation to review v1 from owner@example.org · propose`))
  await main(["skills", "preview", invitation], output)
  assert.ok(lines.includes("\nSKILL.md\n" + body))
  assert.ok(lines.includes("\nreferences/list.md\nrevision one"))
  await assert.rejects(guest.run("accept", invitation, "--yes"), /version/)
  const { itemId: installed } = await guest.run("accept", invitation, "--version", "1", "--yes")
  const path = join(guest.home, ".claude/skills/review/references/list.md")
  await guest.sync()
  assert.equal(existsSync(path), false)
  await guest.run("target", installed, machines[0].id, "claude", "on", "--yes")
  await guest.sync()
  assert.equal(readFileSync(path, "utf8"), "revision one")
  assert.equal(existsSync(join(guest.home, ".agents/skills/review")), false)
  const dir = join(guest.home, "review")
  await guest.run("show", installed, "--out", dir)
  writeFileSync(join(dir, "references/list.md"), "revision two")
  await guest.run("propose", dir, installed, "--version", "1", "--yes")
  const { proposals, grants } = await owner.run("show", itemId)
  await owner.run("approve", itemId, proposals[0].id, "--yes")
  await guest.sync()
  assert.equal(readFileSync(path, "utf8"), "revision one")
  await guest.run("follow", installed, "--version", "2", "--yes")
  await guest.sync()
  assert.equal(readFileSync(path, "utf8"), "revision two")
  await owner.run("rollback", itemId, "1", "--version", "2", "--yes")
  await guest.sync()
  assert.equal(readFileSync(path, "utf8"), "revision one")
  await guest.run("pin", installed, "--version", "2", "--yes")
  await guest.sync()
  assert.equal(readFileSync(path, "utf8"), "revision two")
  await owner.run("revoke", itemId, grants[0].id, "--yes")
  await guest.sync()
  assert.equal(existsSync(path), false)
})

test("a recipient can decline an invitation after a newer publication blocks acceptance", async t => {
  const account = await cliUsers(t)
  const owner = await account("owner")
  const guest = await account("guest")
  const { itemId } = await owner.run("publish", folder(owner.home), "--yes")
  await owner.run("share", itemId, "guest@example.org", "read", "--yes")
  const { invitations } = await guest.run("list")
  const { id } = invitations[0]
  assert.equal((await guest.run("decline", id)).preview, true)
  const preview = await guest.run("preview", id)
  assert.equal(preview.version, 1)
  assert.deepEqual(preview.files, { "references/list.md": "revision one" })
  writeFileSync(join(owner.home, "review/references/list.md"), "revision two")
  await owner.run("publish", join(owner.home, "review"), itemId, "--version", "1", "--yes")
  await assert.rejects(guest.run("accept", id, "--version", "1", "--yes"), { status: 409 })
  await guest.run("decline", id, "--yes")
  const result = await guest.run("list")
  assert.deepEqual(result.invitations, [])
  assert.deepEqual(result.skills, [])
})

test("the public catalog installs an independent copy of the exact listed release", async t => {
  const account = await cliUsers(t)
  const owner = await account("owner")
  const guest = await account("guest")
  const { itemId } = await owner.run("publish", folder(owner.home), "--yes")
  assert.deepEqual((await guest.run("browse")).skills, [])
  await owner.run("public", itemId, "--version", "1", "--yes")
  const [entry] = (await guest.run("browse")).skills
  assert.equal(entry.name, "review")
  await assert.rejects(guest.run("install", entry.name, "--version", "2", "--yes"), { status: 404 })
  const copy = await guest.run("install", entry.name, "--version", "1", "--yes")
  await owner.run("private", itemId, "--version", "1", "--yes")
  assert.deepEqual((await guest.run("browse")).skills, [])
  const { release } = await guest.run("show", copy.itemId)
  assert.equal(release.digest, entry.digest)
})

test("the shared release validator checks names, instructions and all attached text", () => {
  assert.throws(() => releaseFiles({ name: "credentials", body, files: {} }), /private file/)
  assert.throws(() => releaseFiles({ body: body + "\n<!-- private -->", files: {} }), /private content/)
  assert.throws(() => releaseFiles({ body: body + "\n<<<<<<< HEAD", files: {} }), /conflict markers/)
  assert.throws(() => releaseFiles({ body, files: { "refs/.cache/file": "text" } }), /private file/)
  assert.throws(() => releaseFiles({ body, files: { "refs/keys.pem": "text" } }), /private file/)
  assert.throws(() => releaseFiles({ body, files: { "refs/file": "password=secret-example" } }), /private content/)
  assert.throws(() => releaseFiles({ body, files: { "refs/file": "<<<<<<< HEAD" } }), /conflict markers/)
})

test("offline preview and publication agree on frontmatter and archive path limits", async t => {
  const { home } = setup(t)
  const dir = join(home, "review")
  mkdirSync(dir)
  const lines: string[] = []
  const preview = () => main(["skills", "publish", dir, "--workspace", "ws_test", "--json"], { env: {}, log: (line: string) => lines.push(line) })
  const overlong = body.replace("Review a change", "a".repeat(1025))
  writeFileSync(join(dir, "SKILL.md"), overlong)
  assert.throws(() => folderSkill({ name: "review", body: overlong, files: {} }), /1024/)
  await assert.rejects(preview(), /1024/)

  const tagged = body.replace("\n---\nCheck", "\nmetadata: !!set { owner }\n---\nCheck")
  writeFileSync(join(dir, "SKILL.md"), tagged)
  assert.throws(() => folderSkill({ name: "review", body: tagged, files: {} }), /YAML does not parse/)
  await assert.rejects(preview(), /YAML does not parse/)

  const markdown = "\uFEFF" + body.replace("Review a change", "a".repeat(1024) + "\nmetadata: !!map { owner: team }")
  writeFileSync(join(dir, "SKILL.md"), markdown)
  const overlongPath = "é".repeat(51)
  writeFileSync(join(dir, overlongPath), "text")
  assert.throws(() => folderSkill({ name: "review", body: markdown, files: { [overlongPath]: "text" } }), /archive path/)
  await assert.rejects(preview(), /archive path/)
  rmSync(join(dir, overlongPath))

  const prefix = "a".repeat(155)
  const suffix = "é".repeat(50)
  mkdirSync(join(dir, prefix))
  writeFileSync(join(dir, prefix, suffix), "text")
  const skill = { name: "review", body: markdown, files: { [`${prefix}/${suffix}`]: "text" } }
  assert.equal(folderSkill(skill).name, "review")
  assert.equal(await preview(), 0)
  assert.deepEqual(JSON.parse(lines[0]!), { action: "publish", ...skill, preview: true, server: "https://everyplace.dev", workspace: "ws_test" })
})

test("publishing refuses hidden files, links, likely credentials and non-text content before upload", async t => {
  const { home } = setup(t)
  const dir = join(home, "review")
  mkdirSync(dir)
  writeFileSync(join(dir, "SKILL.md"), body)
  const preview = () => main(["skills", "publish", dir, "--workspace", "ws_test"], { env: {} })
  const bad = join(dir, "file")
  writeFileSync(bad, Buffer.from([255]))
  await assert.rejects(preview(), /UTF-8/)
  writeFileSync(bad, "password=secret-example")
  await assert.rejects(preview(), /private content/)
  rmSync(bad)
  symlinkSync(home, bad)
  await assert.rejects(preview(), /links/)
  rmSync(bad)
  writeFileSync(join(dir, ".env"), "")
  await assert.rejects(preview(), /private file/)
})

const execFileAsync = promisify(execFile)

function githubPublishing(t: TestContext, failure?: "directory" | "ancestor" | "pulls" | "protected") {
  const { home } = setup(t)
  const dir = folder(home)
  const calls = join(home, "requests")
  writeFileSync(join(home, "gh"), `#!/usr/bin/env node
const fs = require("node:fs")
const path = process.argv.at(-1)
const body = process.argv.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : null
fs.appendFileSync("requests", JSON.stringify({path, body, method: process.argv[process.argv.indexOf("--method") + 1]}) + "\\n")
const gitTree = (sha, tree) => ({ sha, tree, truncated: false, url: "https://api.github.com/repos/acme/tools/git/trees/" + sha })
const treeEntry = (path, digit) => ({ path, type: "tree", mode: "040000", sha: digit.repeat(40) })
const blobEntry = path => ({ path, type: "blob", mode: "100644", sha: "1".repeat(40) })
const commits = [{ sha: "a".repeat(40), html_url: "https://github.com/acme/tools/commit/abc", commit: { tree: { sha: "b".repeat(40) } } }]
const failure = ${JSON.stringify(failure ?? null)}
if (failure === "pulls" && path.endsWith("/pulls")) {
  console.error("gh: Too Many Requests (HTTP 429)")
  process.exit(1)
}
if (failure === "protected" && path.endsWith("/heads/stable")) {
  console.error("gh: Update is not a fast forward or the branch is protected (HTTP 422)")
  process.exit(1)
}
const response = {
  user: { login: "octo" },
  "repos/acme/tools": { full_name: "acme/tools", default_branch: "stable" },
  "repos/acme/tools/commits?per_page=1": commits,
  "repos/acme/tools/commits?per_page=1&sha=stable": commits,
  ["repos/acme/tools/git/trees/" + "b".repeat(40)]: gitTree("b".repeat(40), [treeEntry("skills", "2")]),
  ["repos/acme/tools/git/trees/" + "2".repeat(40)]: gitTree("2".repeat(40), [treeEntry("review", "3")]),
  ["repos/acme/tools/git/trees/" + "3".repeat(40)]: gitTree("3".repeat(40), [blobEntry("SKILL.md"),
    failure === "ancestor" ? blobEntry("references") : treeEntry("references", "4")]),
  ["repos/acme/tools/git/trees/" + "4".repeat(40)]: gitTree("4".repeat(40), [blobEntry("keep.md"),
    failure === "directory" ? treeEntry("list.md", "5") : blobEntry("list.md")]),
  "repos/acme/tools/git/trees": { sha: "c".repeat(40) },
  "repos/acme/tools/git/commits": { sha: "d".repeat(40) },
  "repos/acme/tools/git/refs/heads/stable": { object: { sha: body?.sha } },
  "repos/acme/tools/pulls": { number: 42 },
  "repos/acme/tools/git/refs": { ref: body?.ref, object: { sha: body?.sha } },
}
console.log(JSON.stringify(response[path]))
`, { mode: 0o755 })
  const run = async (login: string, ...flags: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        new URL("../cli/bin/everyplace.mjs", import.meta.url).pathname, "skills", "publish", dir,
        "--github", "acme/tools", "--login", login, "--json", ...flags,
      ], { cwd: home, env: { HOME: home, PATH: home + ":" + process.env.PATH }, encoding: "utf8" })
      return { status: 0, stdout, stderr }
    } catch (error) {
      if (error && typeof error === "object" && "stdout" in error && "stderr" in error && "code" in error && typeof error.code === "number") {
        return { status: error.code, stdout: String(error.stdout), stderr: String(error.stderr) }
      }
      throw error
    }
  }
  const requests = () => readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { run, calls, requests }
}

describe("GitHub skill publishing", { concurrency: 4 }, () => {
test("GitHub publishing previews offline and commits the folder on a new branch as the expected user", async t => {
  const { run, calls, requests } = githubPublishing(t)
  const preview = await run("octo")
  assert.equal(preview.status, 0, preview.stderr)
  assert.deepEqual(JSON.parse(preview.stdout).paths, ["skills/review/SKILL.md", "skills/review/references/list.md"])
  assert.equal(existsSync(calls), false)
  assert.match((await run("wrong", "--yes")).stderr, /expected one/)
  const published = await run("octo", "--yes")
  assert.equal(published.status, 0, published.stderr)
  const callsMade = requests()
  assert.ok(callsMade.some(call => call.path === "repos/acme/tools/commits?per_page=1&sha=stable"))
  const writes = callsMade.filter(call => call.body)
  assert.deepEqual(writes.map(r => r.path), ["trees", "commits", "refs"].map(kind => "repos/acme/tools/git/" + kind))
  assert.equal(writes[0].body.base_tree, "b".repeat(40))
  assert.deepEqual(writes[0].body.tree, [
    { path: "skills/review/SKILL.md", type: "blob", mode: "100644", content: body },
    { path: "skills/review/references/list.md", type: "blob", mode: "100644", content: "revision one" },
  ])
  assert.deepEqual(writes[1].body.parents, ["a".repeat(40)])
  assert.equal(writes[1].body.tree, "c".repeat(40))
  assert.match(writes[2].body.ref, /^refs\/heads\/everyplace\/review-/)
  assert.equal(writes[2].body.sha, "d".repeat(40))
  assert.equal(JSON.parse(published.stdout).url, `https://github.com/acme/tools/compare/stable...everyplace/review-${"d".repeat(12)}`)
})

test("GitHub publishing refuses file and directory collisions before writing", async t => {
  for (const [collision, path] of [["directory", "skills/review/references/list.md"], ["ancestor", "skills/review/references"]] as const) {
    const { run, requests } = githubPublishing(t, collision)
    const published = await run("octo", "--yes")
    assert.notEqual(published.status, 0)
    assert.ok(published.stderr.includes(`GitHub path collision at ${path}.`), published.stderr)
    assert.equal(requests().some(call => call.body), false)
  }
})

test("GitHub publishing can open a pull request or fast-forward the default branch", async t => {
  const { run, calls, requests } = githubPublishing(t)
  assert.match((await run("octo", "--direct", "--pr", "--yes")).stderr, /Choose either/)
  assert.equal(JSON.parse((await run("octo", "--direct")).stdout).mode, "direct")
  assert.equal(JSON.parse((await run("octo", "--pr")).stdout).mode, "pr")
  assert.equal(existsSync(calls), false)
  const direct = await run("octo", "--direct", "--yes")
  assert.equal(direct.status, 0, direct.stderr)
  assert.equal(JSON.parse(direct.stdout).url, "https://github.com/acme/tools/commit/" + "d".repeat(40))
  assert.deepEqual(requests().filter(r => r.body).slice(2), [{
    method: "PATCH", path: "repos/acme/tools/git/refs/heads/stable", body: { sha: "d".repeat(40), force: false },
  }])
  const pull = await run("octo", "--pr", "--yes")
  assert.equal(pull.status, 0, pull.stderr)
  assert.equal(JSON.parse(pull.stdout).url, "https://github.com/acme/tools/pull/42")
  const head = "everyplace/review-" + "d".repeat(12)
  assert.deepEqual(requests().slice(-2), [
    { method: "POST", path: "repos/acme/tools/git/refs", body: { ref: "refs/heads/" + head, sha: "d".repeat(40) } },
    { method: "POST", path: "repos/acme/tools/pulls", body: { head, base: "stable", title: "feat(skills): publish review" } },
  ])
})

test("GitHub publishing keeps the selected mode if a write fails", async t => {
  const pr = githubPublishing(t, "pulls")
  const partial = await pr.run("octo", "--pr", "--yes")
  assert.notEqual(partial.status, 0)
  assert.match(partial.stderr, /rate limit/)
  assert.ok(partial.stderr.includes("https://github.com/acme/tools/compare/stable...everyplace/review-"))
  assert.equal(pr.requests().at(-1).path, "repos/acme/tools/pulls")
  assert.equal(pr.requests().some(r => r.method === "PATCH"), false)

  const direct = githubPublishing(t, "protected")
  const refused = await direct.run("octo", "--direct", "--yes")
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /branch rules/)
  assert.equal(direct.requests().at(-1).path, "repos/acme/tools/git/refs/heads/stable")
})
})

test("import previews and syncs a personal collection and refuses to replace a different release", async t => {
  const account = await cliUsers(t)
  const { home, run, pair, sync } = await account("author")
  const root = join(home, "course")
  const dir = folder(root)
  const other = join(root, "animate")
  mkdirSync(other)
  writeFileSync(join(other, "SKILL.md"), "---\nname: animate\ndescription: Check movement\n---\nAnimate.")
  const preview = await run("import", root)
  assert.equal(preview.preview, true)
  assert.equal((await run("list")).skills.length, 0)
  const first = await run("import", root, "--yes")
  assert.deepEqual(first.skills.map((s: { name: string }) => s.name), ["animate", "review"])
  assert.equal(first.skills[1].version, 1)
  assert.deepEqual(await run("import", root, "--yes"), first)
  await pair()
  const ref = join(home, ".agents/skills/review/references/list.md")
  assert.equal(readFileSync(ref, "utf8"), "revision one")
  writeFileSync(join(dir, "references/list.md"), "revision two")
  mkdirSync(join(root, "first"))
  writeFileSync(join(root, "first/SKILL.md"), "---\nname: first\ndescription: Check order\n---\nFirst.")
  await assert.rejects(run("import", root, "--yes"), /review differs from v1/)
  assert.equal((await run("list")).skills.length, 2)
  assert.equal(await sync(), 0)
  assert.equal(readFileSync(ref, "utf8"), "revision one")
})

test("parallel importSkills rejects on Phase 1 mismatch before any publish and preserves sorted output", async t => {
  const { home } = setup(t)
  const root = join(home, "many")
  mkdirSync(root)
  const names = ["zeta", "alpha", "middle", "delta", "beta", "gamma"]
  for (const name of names) {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\nBody ${name}`)
  }
  const calls: string[] = []
  const remote = new Map<string, { itemId: string; version: number; digest: string; body: string; files: Record<string, string> }>([
    ["zeta", { itemId: "it_zeta", version: 1, digest: "d_zeta", body: "---\nname: zeta\ndescription: zeta desc\n---\nDIFFERENT", files: {} }],
  ])
  const { skills } = await import("../cli/src/skills.mjs")
  const post = async (_server: URL, _path: string, req: any) => {
    calls.push(`${req.action}:${req.name ?? req.itemId ?? ""}`)
    await new Promise(resolve => setTimeout(resolve, req.name === "alpha" ? 25 : 5))
    if (req.action === "list") return { skills: [...remote.entries()].map(([name, s]) => ({ name, itemId: s.itemId, version: s.version })) }
    if (req.action === "show") {
      const found = [...remote.values()].find(s => s.itemId === req.itemId)!
      return { release: { version: found.version, digest: found.digest, body: found.body, files: found.files } }
    }
    if (req.action === "publish") {
      const itemId = `it_${req.name}`
      remote.set(req.name, { itemId, version: 1, digest: `d_${req.name}`, body: req.body, files: req.files })
      return { itemId }
    }
    throw new Error("unexpected " + req.action)
  }
  const env = { EVERYPLACE_SKILLS_TOKEN: "tok" }
  const runImport = async () => {
    const lines: string[] = []
    await skills(["import", root, "--yes", "--workspace", "ws_one", "--server", "https://example.test", "--json"], {
      command: "skills", env, log: (line: string) => lines.push(line), post,
    })
    return JSON.parse(lines.at(-1)!)
  }
  await assert.rejects(runImport(), /zeta differs from v1/)
  assert.equal(calls.some(call => call.startsWith("publish:")), false)

  // Fix zeta to match and verify parallel Phase 2 preserves sorted pin order despite varying RTT.
  remote.get("zeta")!.body = "---\nname: zeta\ndescription: zeta desc\n---\nBody zeta"
  const result = await runImport()
  assert.deepEqual(result.skills.map((s: { name: string }) => s.name), [...names].sort())
})
