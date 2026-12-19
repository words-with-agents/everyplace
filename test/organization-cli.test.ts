import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { user } from "../server/databases/default/auth.ts"
import { initializeWorkspaces } from "../server/utils/everyplace.ts"
import { OrganizationActionBody } from "../server/utils/organization-actions.ts"
import { organizationRequest } from "../server/utils/organizations.ts"
import { organizationCliUser } from "../server/utils/skill-access.ts"
import { testAuth, testDb } from "./helpers.ts"

function collection(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "organization-skills-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function add(name: string) {
    const dir = join(root, name)
    mkdirSync(join(dir, "refs"), { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Check files\n---\nRead refs/list.md`)
    writeFileSync(join(dir, "refs/list.md"), "revision one")
    return dir
  }
  return { root, add }
}

function cli(env: Record<string, string>) {
  return async (...argv: string[]) => {
    const lines: string[] = []
    const code = await main([...argv, "--json"], { env, log: (line: string) => lines.push(line) })
    assert.equal(code, 0)
    assert.equal(lines.length, 1)
    return JSON.parse(lines[0]!)
  }
}

function accounts(t: TestContext) {
  const db = testDb()
  const plugin = testAuth(db)
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, "https://test.example.org")
    const workspace = /^\/api\/workspaces\/(ws_[a-z0-9]+)\/organizations$/.exec(url.pathname)?.[1]
    if (!workspace) assert.equal(url.pathname, "/api/organizations")
    assert.equal(init.redirect, "error")
    const input = parse(OrganizationActionBody, JSON.parse(String(init.body)))
    const auth = new Headers(init.headers).get("authorization")
    const { userId, workspaceId } = await organizationCliUser(db, plugin.api, auth, workspace, input)
    // As the route does: the CLI token in `Authorization` stands in for the session.
    const headers = async () => new Headers(init.headers)
    return Response.json(await organizationRequest(db, { api: plugin.api, headers }, userId, workspaceId, input))
  })
  return async (id: string, explicitWorkspace = false) => {
    await db.insert(user).values({ id, name: id, email: id + "@example.org", emailVerified: true })
    const [workspace] = await initializeWorkspaces(db, id)
    const issued = await organizationRequest(db, plugin.as(id), id, workspace!.id, { action: "cli-token" })
    assert.ok("token" in issued)
    const env = { ...(explicitWorkspace && { EVERYPLACE_WORKSPACE: workspace!.id }), EVERYPLACE_SERVER: "https://test.example.org", EVERYPLACE_ORG_TOKEN: issued.token }
    return cli(env)
  }
}

test("all folders are checked offline and personal tokens cannot be used for organization actions", async t => {
  const run = cli({ EVERYPLACE_WORKSPACE: "ws_test", EVERYPLACE_SKILLS_TOKEN: "personal" })
  const { root, add } = collection(t)
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"))
  add("check")
  const dir = add("review")
  const preview = await run("skills", "import", root, "--org", "quiver")
  assert.equal(preview.preview, true)
  assert.deepEqual(preview.skills.map((skill: { name: string }) => skill.name), ["check", "review"])
  assert.equal(preview.skills[1].files["refs/list.md"], "revision one")
  await assert.rejects(run("skills", "import", root, "--org", "quiver", "--yes"), /EVERYPLACE_ORG_TOKEN/)
  await assert.rejects(run("org", "list"), /EVERYPLACE_ORG_TOKEN/)
  await assert.rejects(run("org", "create", "wrong--name"), /slug/)
  await assert.rejects(run("skills", "install", "quiver/review/extra"), /skill name/)
  await assert.rejects(run("skills", "update", "quiver/review", "--version", "1"), /update/)
  writeFileSync(join(dir, "refs/list.md"), "<!-- private -->")
  await assert.rejects(run("skills", "import", root, "--org", "quiver", "--yes"), /private content/)
  symlinkSync(dir, join(root, "alias"))
  await assert.rejects(run("skills", "import", root, "--org", "quiver", "--yes"), /skill folders/)
  assert.equal(network.mock.callCount(), 0)
})

test("server-invalid frontmatter in a later folder prevents any publication", async t => {
  const owner = await accounts(t)("owner")
  await owner("org", "create", "quiver", "--yes")
  const { root, add } = collection(t)
  add("check")
  const later = add("review")
  writeFileSync(join(later, "SKILL.md"), "---\nname: review\ndescription: Check files\nmetadata:\n  version: 1\n---\nRead")
  await assert.rejects(owner("skills", "import", root, "--org", "quiver", "--yes"), /metadata.*string values/)
  assert.deepEqual((await owner("skills", "list", "--org", "quiver")).skills, [])
  await assert.rejects(owner("skills", "import", root, "--org", "quiver"), /metadata.*string values/)
})

test("reserved attachment keys are rejected before publishing or parsing away files", async t => {
  const owner = await accounts(t)("owner")
  await owner("org", "create", "quiver", "--yes")
  const { root, add } = collection(t)
  add("check")
  const later = add("review")
  writeFileSync(join(later, "constructor"), "attachment")
  await assert.rejects(owner("skills", "import", root, "--org", "quiver", "--yes"), /unsupported root attachment name constructor/)
  assert.deepEqual((await owner("skills", "list", "--org", "quiver")).skills, [])

  for (const key of ["constructor", "prototype", "__proto__"]) {
    assert.throws(() => parse(OrganizationActionBody, { action: "skills", slug: "quiver", input: {
      action: "publish", name: "review", body: "body", files: { [key]: "attachment" },
    } }), /Unsupported root attachment name/)
  }
})

test("a pending invitation can be canceled before the recipient joins", async t => {
  const account = accounts(t)
  const owner = await account("owner", true)
  const guest = await account("guest")
  await owner("org", "create", "quiver", "--yes")
  await owner("org", "invite", "guest@example.org", "admin", "--org", "quiver", "--yes")
  const { invitations } = await owner("org", "members", "--org", "quiver")
  assert.equal(invitations[0].role, "admin")
  await owner("org", "cancel", invitations[0].id, "--org", "quiver", "--yes")
  assert.deepEqual((await guest("org", "list")).invitations, [])
})

test("imports pin exact releases, skip identical folders and check all collisions before publishing", async t => {
  const owner = await accounts(t)("owner")
  const { root, add } = collection(t)
  const dir = add("review")
  const publish = () => owner("skills", "import", root, "--org", "quiver", "--yes")
  assert.equal((await owner("org", "create", "quiver")).preview, true)
  assert.deepEqual((await owner("org", "list")).organizations, [])
  await owner("org", "create", "quiver", "--yes")
  const imported = await publish()
  assert.equal(imported.skills.length, 1)
  const pin = imported.skills[0]
  assert.equal(pin.name, "review")
  assert.equal(pin.version, 1)
  assert.ok(pin.digest)
  const saved = await owner("skills", "show", pin.itemId, "--version", "1", "--org", "quiver")
  assert.equal(saved.itemId, pin.itemId)
  assert.equal(saved.release.version, pin.version)
  assert.equal(saved.release.digest, pin.digest)
  assert.match(saved.release.body, /name: review/)
  assert.deepEqual(saved.release.files, { "refs/list.md": "revision one" })
  assert.deepEqual(await publish(), imported)
  add("check")
  writeFileSync(join(dir, "refs/list.md"), "revision two")
  await assert.rejects(publish(), /review differs/)
  const list = await owner("skills", "list", "--org", "quiver")
  assert.equal(list.skills.length, 1)
  const release = await owner("skills", "publish", dir, pin.itemId, "--version", "1", "--org", "quiver", "--yes")
  assert.equal(release.version, 2)
  assert.notEqual(release.digest, pin.digest)
  const result = await publish()
  assert.deepEqual(result.skills.map((row: { version: number }) => row.version), [1, 2])
})

test("members propose edits and explicitly refresh their installed skills", async t => {
  const account = accounts(t)
  const owner = await account("owner")
  const guest = await account("guest")
  await owner("org", "create", "quiver", "--yes")
  await owner("org", "invite", "guest@example.org", "--org", "quiver", "--yes")
  const [invitation] = (await guest("org", "list")).invitations
  assert.equal(invitation.role, "member")
  await guest("org", "accept", invitation.id, "--yes")
  const { root, add } = collection(t)
  const check = add("check")
  const dir = add("review")
  const { skills } = await owner("skills", "import", root, "--org", "quiver", "--yes")
  const { itemId } = skills[1]
  const installed = await guest("skills", "install", "quiver/review", "--version", "1", "--yes")
  assert.equal(installed.version, 1)
  await guest("skills", "install", "quiver/check", "--yes")
  writeFileSync(join(check, "refs/list.md"), "revision two")
  await owner("skills", "publish", check, skills[0].itemId, "--version", "1", "--org", "quiver", "--yes")
  writeFileSync(join(dir, "refs/list.md"), "revision two")
  await guest("skills", "propose", dir, itemId, "--version", "1", "--org", "quiver", "--yes")
  const { proposals } = await owner("skills", "show", itemId, "--org", "quiver")
  await owner("skills", "approve", itemId, proposals[0].id, "--org", "quiver", "--yes")
  const { updated } = await guest("skills", "update", "quiver/review", "--yes")
  assert.equal(updated.length, 1)
  assert.equal(updated[0].itemId, installed.itemId)
  assert.equal(updated[0].version, 2)
  await owner("skills", "rollback", itemId, "1", "--version", "2", "--org", "quiver", "--yes")
  const all = await guest("skills", "update", "--yes")
  assert.deepEqual(all.updated.map((row: { version: number }) => row.version).sort(), [2, 3])
  assert.deepEqual((await guest("skills", "update", "--org", "quiver", "--yes")).updated, [])
  const { selfId } = await guest("org", "members", "--org", "quiver")
  await owner("org", "role", selfId, "admin", "--org", "quiver", "--yes")
  assert.equal((await guest("org", "list")).organizations[0].role, "admin")
  await owner("org", "remove", selfId, "--org", "quiver", "--yes")
  assert.deepEqual((await guest("org", "list")).organizations, [])
})
