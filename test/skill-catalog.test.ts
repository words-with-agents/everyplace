import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import { defineHandler } from "h3"
import { user } from "../server/databases/default/auth.ts"
import { publicSkills, skillReleases } from "../server/databases/default/everyplace.ts"
import { createWorkspace } from "../server/utils/everyplace.ts"
import { extractFrontmatterDescription, releaseMcp, serveCatalog } from "../server/utils/skill-catalog.ts"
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

test("one file of a skill is served without reading the others", async () => {
  const { db, library } = await setup()
  const files: Record<string, string> = {
    "a b.md": "Space", "ünï/x.json": "{}", "q'uote.txt": "\"", "deep/__x/y.md": "Deep", "dollar$.md": "$", "arr[0].md": "", "50%.md": "%",
    ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`references/n${i}.md`, `${i} ${"Read the notes. ".repeat(500)}`])),
  }
  const body = "---\nname: many\ndescription: Many\n---\nBody"
  const { itemId } = await library.run({ action: "publish", name: "many", body, files })
  await library.run({ action: "visibility", itemId, version: 1, public: true })

  const sqlite = (db as typeof db & { $client: DatabaseSync }).$client
  let bytes = 0
  const logged = drizzle({ client: sqlite, logger: { logQuery(query, params) {
    bytes += JSON.stringify(sqlite.prepare(query).all(...params as string[])).length
  } } })
  const read = async (path: string, init?: RequestInit) => {
    bytes = 0
    const response = (await serveCatalog(logged, new Request("https://example.test/.well-known/" + path, init)))!
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), bytes }
  }
  const address = (path: string) => `many/${path.split("/").map(encodeURIComponent).join("/")}`
  const stored = await db.select().from(publicSkills).where(eq(publicSkills.itemId, itemId))
  const etag = `"${stored[0]!.discovery!.metadata.digest}"`
  const served = async () => {
    const answers: Record<string, Awaited<ReturnType<typeof read>>> = {}
    for (const root of ["skills", "agent-skills"]) {
      for (const [path, content] of Object.entries({ "SKILL.md": body, ...files })) {
        const answer = answers[`${root} ${path}`] = await read(`${root}/${address(path)}`)
        assert.deepEqual([answer.status, answer.headers.etag, answer.body], [200, etag, content], path)
        assert.equal(answer.headers["cache-control"], "public, no-cache")
      }
      for (const path of ["missing.md", "references", "../many/SKILL.md", "%2e%2e%2fSKILL.md", "%E0%A4%A", "$.md"]) {
        const answer = answers[`${root} ${path}`] = await read(`${root}/many/${path}`)
        // An address with `..` is resolved before it arrives, so it names the file that it ends at.
        const found = path === "../many/SKILL.md"
        assert.deepEqual([answer.status, answer.headers.etag], found ? [200, etag] : [404, undefined], path)
      }
      const file = `${root}/${address("references/n7.md")}`
      const head = answers[`${root} HEAD`] = await read(file, { method: "HEAD" })
      assert.deepEqual([head.status, head.headers.etag, head.body], [200, etag, ""])
      for (const [match, status] of [[etag, 304], ["*", 304], ['"other"', 200]] as const) {
        const answer = answers[`${root} if ${match}`] = await read(file, { headers: { "if-none-match": match } })
        assert.equal(answer.status, status, match)
        if (match !== "*") assert.equal(answer.headers.etag, etag, match)
      }
    }
    return answers
  }
  // Without a current record, `*` is answered with the tag of the file instead of the tag of the skill.
  const withoutBytes = (answers: Awaited<ReturnType<typeof served>>) => Object.entries(answers)
    .filter(([name]) => !name.endsWith("if *")).map(([name, { status, headers, body }]) => [name, status, headers, body])

  const current = await served()
  const one = current["skills references/n7.md"]!.bytes
  assert.ok(one < 20_000, `one 8 KB file read ${one} bytes`)
  assert.ok(current["skills SKILL.md"]!.bytes < 10_000)

  // A skill that an older worker published has no current record, so its digest needs every file. The answers are the same.
  for (const discovery of [null, { ...stored[0]!.discovery!, version: 99 }]) {
    await db.update(publicSkills).set({ discovery }).where(eq(publicSkills.itemId, itemId))
    const legacy = await served()
    assert.deepEqual(withoutBytes(legacy), withoutBytes(current))
    assert.ok(legacy["skills references/n7.md"]!.bytes > 20 * one)
  }
})

test("a release serves its own files over MCP", async () => {
  const handler = defineHandler(releaseMcp({ ...folder, version: 3, files: { ...folder.files, "nested/a.md": "Nested" } }))
  async function rpc(method: string, params = {}) {
    const response = await handler.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }))
    return response.json()
  }
  const { result: info } = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  assert.deepEqual([info.serverInfo.name, info.serverInfo.version], ["notes", "3"])
  const { result: { resources } } = await rpc("resources/list")
  assert.deepEqual(resources.map((file: { uri: string, size: number }) => [file.uri, file.size]), [
    ["skill://notes/SKILL.md", folder.body.length], ["skill://notes/a.md", 1], ["skill://notes/nested/a.md", 6], ["skill://notes/z.md", 1],
  ])
  assert.equal((await rpc("resources/read", { uri: "skill://notes/nested/a.md" })).result.contents[0].text, "Nested")
  assert.equal((await rpc("resources/read", { uri: "skill://notes/missing.md" })).error.code, -32002)
})

test("extractFrontmatterDescription parses valid descriptions and rejects empty or non-string values", () => {
  assert.equal(extractFrontmatterDescription(folder.body), "First")
  assert.equal(extractFrontmatterDescription("---\nname: notes\ndescription: 123\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\nname: notes\ndescription:   \n---\n"), null)
  assert.equal(extractFrontmatterDescription("plain markdown"), null)
})
