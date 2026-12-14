import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
import { user } from "../server/databases/default/auth.ts"
import { publicSkills, skillReleases } from "../server/databases/default/everyplace.ts"
import { createWorkspace } from "../server/utils/everyplace.ts"
import { serveCatalog } from "../server/utils/skill-catalog.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { testDb } from "./helpers.ts"

const stale = "sha256:" + "0".repeat(64)
const folder = { name: "notes", body: "---\nname: notes\ndescription: First\n---\n", files: { "z.md": "Z", "a.md": "A" } }

async function setup() {
  const db = testDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true })
  const workspace = await createWorkspace(db, "owner", "Work")
  const library = await skillLibrary(db, "owner", workspace.id)
  const { itemId } = await library.run({ action: "publish", ...folder })
  // Another gzip implementation may have compressed the original release.
  await db.update(skillReleases).set({ digest: stale })
  const read = async (path: string, method = "GET") => (await serveCatalog(db, new Request("https://example.test/.well-known/" + path, { method })))!
  return { db, library, itemId, read }
}

async function digestOf(response: Response) {
  assert.equal(response.status, 200)
  return "sha256:" + createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex")
}

test("discovery serves the exact published archive until the owner replaces or removes it", async t => {
  const { db, library, itemId, read } = await setup()
  const zip = t.mock.method(globalThis, "CompressionStream")
  await library.run({ action: "visibility", itemId, version: 1, public: true })
  assert.equal(zip.mock.callCount(), 1)
  assert.equal((await library.show(itemId, 1)).release.digest, stale)
  zip.mock.resetCalls()
  const select = t.mock.method(db, "select")
  const v2 = await (await read("agent-skills/index.json")).json()
  const v1 = await (await read("skills/index.json")).json()
  assert.deepEqual(v1.skills[0].files, ["SKILL.md", "a.md", "z.md"])
  const { digest } = v2.skills[0]
  assert.equal(v1.skills[0].version, digest.slice(7, 19))
  assert.deepEqual(await library.request({ action: "browse" }), {
    skills: [{ name: "notes", version: 1, description: "First", digest }],
  })
  assert.equal(select.mock.callCount(), 3)
  assert.equal(await digestOf(await read("agent-skills/notes.tar.gz")), digest)
  assert.equal(select.mock.callCount(), 4)
  assert.equal((await read("agent-skills/notes.tar.gz", "HEAD")).status, 200)
  assert.equal(zip.mock.callCount(), 0)

  await library.run({ action: "publish", itemId, version: 1, ...folder, body: folder.body.replace("First", "Second"), files: {} })
  await library.run({ action: "visibility", itemId, version: 2, public: true })
  const next = await (await read("agent-skills/index.json")).json()
  assert.equal(next.skills[0].description, "Second")
  assert.equal(next.skills[0].type, "skill-md")
  assert.equal(await digestOf(await read("agent-skills/notes/SKILL.md")), next.skills[0].digest)
  assert.equal((await read("skills/notes/z.md")).status, 404)
  const single = await read("agent-skills/notes.tar.gz")
  assert.match(gunzipSync(new Uint8Array(await single.arrayBuffer())).toString(), /description: Second/)
  assert.equal(zip.mock.callCount(), 1)
  await library.run({ action: "visibility", itemId, version: 2, public: false })
  assert.deepEqual((await (await read("agent-skills/index.json")).json()).skills, [])
  assert.equal((await read("skills/notes/SKILL.md")).status, 404)
  assert.equal((await read("agent-skills/notes.tar.gz")).status, 404)
})

test("legacy discovery hashes the runtime archive without rewriting the release or the catalog", async () => {
  const { db, library, itemId, read } = await setup()
  await db.insert(publicSkills).values({ itemId, name: folder.name, version: 1 })
  const v2 = await (await read("agent-skills/index.json")).json()
  const digest = await digestOf(await read("agent-skills/notes.tar.gz"))
  assert.equal(v2.skills[0].digest, digest)
  assert.equal((await library.show(itemId, 1)).release.digest, stale)
  const [entry] = await db.select().from(publicSkills)
  assert.ok(entry)
  assert.equal(entry.discovery, null)
  assert.equal(entry.archive, null)
})

test("discovery ignores data left by an older worker that changes the public version", async () => {
  const { db, library, itemId, read } = await setup()
  await library.run({ action: "visibility", itemId, version: 1, public: true })
  const first = await (await read("agent-skills/index.json")).json()
  const firstFiles = await (await read("skills/index.json")).json()
  await library.run({ action: "publish", itemId, version: 1, ...folder, body: folder.body.replace("First", "Second"), files: { "b.md": "B" } })
  await library.run({ action: "visibility", itemId, version: 2, public: true })
  assert.notEqual(await digestOf(await read("agent-skills/notes.tar.gz")), first.skills[0].digest)

  await db.insert(publicSkills).values({ itemId, name: folder.name, version: 1 })
    .onConflictDoUpdate({ target: publicSkills.itemId, set: { name: folder.name, version: 1 } })

  assert.deepEqual(await (await read("agent-skills/index.json")).json(), first)
  assert.deepEqual(await (await read("skills/index.json")).json(), firstFiles)
  assert.deepEqual(await library.request({ action: "browse" }), {
    skills: [{ name: "notes", version: 1, description: "First", digest: first.skills[0].digest }],
  })
  assert.equal(await digestOf(await read("agent-skills/notes.tar.gz")), first.skills[0].digest)
})
