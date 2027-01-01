import assert from "node:assert/strict"
import { test } from "node:test"
import { apiKey } from "@better-auth/api-key"
import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { eq } from "drizzle-orm"
import { assertBodySize, defineValidatedHandler, H3, readBody } from "h3"
import apiBodyLimit from "../server/middleware/api-body-limit.ts"
import { everyplaceItems as items } from "../server/databases/default/everyplace.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { organizationRequest } from "../server/utils/organizations.ts"
import { SkillActionBody } from "../server/utils/skill-actions.ts"
import { folderSkill, peekReleaseMcpPlan, releaseMcp } from "../server/utils/skill-catalog.ts"
import { readLimited } from "../server/utils/webhooks.ts"
import { DESIGN_SHEET } from "../shared/design-sheet.ts"
import { MAX_ITEMS_BATCH_REQUEST_BYTES } from "../shared/items-batch.ts"
import { measuredD1, testAuth } from "./helpers.ts"

const folder = (name: string, files: Record<string, string> = {}) => ({ name, body: `---\nname: ${name}\ndescription: Check a page\n---\nbody`, files })

// --- Agent tokens -------------------------------------------------------------------------------

test("an agent token for 100 skills stays within D1's 100 bound values and still refuses unknown or repeated ids", async () => {
  const { db, sqlite, account } = await measuredD1()
  const owner = await account("owner")
  const auth = testAuth(db).as("owner")
  const run = (input: Parameters<typeof organizationRequest>[4]) => organizationRequest(db, auth, "owner", owner.workspace, input)
  await run({ action: "create", slug: "acme" })
  await run({ action: "create", slug: "other" })
  const publish = async (slug: string) => (await run({ action: "skills", slug, input: { action: "publish", ...folder("first") } }) as { itemId: string }).itemId
  const first = await publish("acme"), foreign = await publish("other")
  const [seed] = await db.select().from(items).where(eq(items.id, first))
  const ids = [first, ...Array.from({ length: 99 }, (_, i) => `it_bulk${i}`)]
  for (const [i, id] of ids.slice(1).entries()) await db.insert(items).values({ ...seed!, id, name: `skill-${i}` })

  // node:sqlite binds far more values than D1 does, so count them.
  const bound: number[] = []
  const prepare = sqlite.prepare
  sqlite.prepare = query => {
    const statement = prepare.call(sqlite, query)
    for (const method of ["all", "get", "run"] as const) {
      const original = statement[method].bind(statement) as (...params: unknown[]) => unknown
      Object.assign(statement, { [method]: (...params: unknown[]) => (bound.push(params.length), original(...params)) })
    }
    return statement
  }
  const issue = (itemIds: string[]) => run({ action: "agent-token", slug: "acme", name: "Bot", itemIds })
  const { token } = await issue(ids) as { token: string }
  assert.ok(token)
  assert.ok(bound.length > 0)
  assert.ok(Math.max(...bound) <= 100, `a statement bound ${Math.max(...bound)} values`)

  const { tokens } = await run({ action: "members", slug: "acme" }) as { tokens: { itemIds: string[] }[] }
  assert.deepEqual(tokens.map(row => row.itemIds), [ids])
  for (const wrong of [[...ids.slice(1), foreign], [...ids.slice(1), "it_missing"], [...ids.slice(0, 99), first], [first, first]])
    await assert.rejects(issue(wrong), { status: 404 })
})

// --- Design sheets ------------------------------------------------------------------------------

test("agents get a skill without its design sheet, which stays in the database", async () => {
  const { db, track, account } = await measuredD1()
  const owner = await account("owner"), guest = await account("guest")
  for (const { id, workspace } of [owner, guest]) await setAgentAccess(db, id, workspace, "publish")
  const big = "<p>\u00e9</p>\n".repeat(40_000)
  const cases: Record<string, Record<string, string> | null> = {
    none: null,
    empty: {},
    only: { [DESIGN_SHEET]: "<p>x</p>" },
    blank: { [DESIGN_SHEET]: "", "a.md": "a" },
    names: { "z.md": "z", [DESIGN_SHEET]: "s", "10": "ten", "2": "two", "ref/\u00fc \"q\".md": "\u00f1\u0000\u2028\u{1f600}\\", "ref/design-sheet.html": "nested" },
    plain: { "a.md": "a" },
    big: { [DESIGN_SHEET]: big, "theme.css": "c" },
  }
  // What an agent got when the server read the whole folder and dropped the sheet itself.
  const expected = (files: Record<string, string> | null) => {
    const { [DESIGN_SHEET]: sheet, ...rest } = files ?? {}
    return { files: rest, ...(sheet !== undefined && { omitted: [DESIGN_SHEET] }) }
  }
  const mine = agentLibrary(db, "owner"), theirs = agentLibrary(db, "guest")
  for (const [name, files] of Object.entries(cases)) {
    const id = "it_" + name, { body } = folder(name)
    await db.insert(items).values({ id, workspaceId: owner.workspace, kind: "skill", name, body, files, source: "", version: 1, updatedAt: 1, revision: 1 })
    const read = await track(() => mine.read(owner.workspace, id))
    const base = await track(() => mine.proposalBase(owner.workspace, id))
    assert.equal(JSON.stringify(read.result), JSON.stringify({ id, kind: "skill", name, version: 1, body, ...expected(files) }), name)
    assert.equal(JSON.stringify(base.result), JSON.stringify({ itemId: id, version: 1, name, body, ...expected(files) }), name)
    assert.ok(read.read < 1500 && base.read < 1500, `${name} read ${read.read} and ${base.read} bytes`)
  }

  const { itemId } = await owner.library.run({ action: "publish", ...folder("shared", cases.big!) })
  await owner.library.run({ action: "share", itemId, email: "guest@example.test", role: "propose" })
  const [invitation] = (await guest.library.list()).invitations
  const { itemId: copy } = await guest.library.run({ action: "accept", invitationId: invitation!.id, version: 1 }) as { itemId: string }
  const { body } = folder("shared")
  const read = await track(() => theirs.read(guest.workspace, copy))
  const base = await track(() => theirs.proposalBase(guest.workspace, copy))
  assert.equal(JSON.stringify(read.result), JSON.stringify({ id: copy, kind: "skill", name: "shared", version: 1, body, ...expected(cases.big!) }))
  assert.equal(JSON.stringify(base.result), JSON.stringify({ itemId: copy, version: 1, name: "shared", body, ...expected(cases.big!) }))
  assert.ok(read.read < 1500 && base.read < 1500, `a shared copy read ${read.read} and ${base.read} bytes`)

  assert.equal(await mine.read(owner.workspace, "it_missing"), undefined)
  assert.equal(await theirs.read(owner.workspace, "it_big"), undefined)
  await assert.rejects(mine.proposalBase(owner.workspace, "it_missing"), { status: 404 })
  await assert.rejects(theirs.proposalBase(owner.workspace, "it_big"), { status: 404 })
})

// --- Request size -------------------------------------------------------------------------------

const limit = MAX_ITEMS_BATCH_REQUEST_BYTES
const auth = betterAuth({
  baseURL: "https://everyplace.test", secret: "test-only-auth-secret-2uz8en6tvw4m3ypq", logger: { disabled: true },
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], apikey: [] }),
  emailAndPassword: { enabled: true }, plugins: [apiKey()],
})
let handled = 0
const app = new H3()
  .use(apiBodyLimit)
  .use(() => { handled++ })
  .all("/api/auth/**", event => auth.handler(event.req))
  .post("/api/skills", defineValidatedHandler({
    validate: { body: SkillActionBody },
    async handler(event) {
      const input = await event.req.json()
      return { name: "files" in input ? folderSkill(input).name : null }
    },
  }))
  .post("/api/hooks/:id/:token", async event => {
    if (!await readLimited(event.req)) return new Response(null, { status: 413 })
    return "ok"
  })
  .post("/api/device/:operation", () => "ok")
  .post("/api/telemetry", async event => {
    assertBodySize(event, 512)
    return { got: await readBody(event) }
  })
  .post("/api/mcp", async event => {
    assert.equal((await peekReleaseMcpPlan(event.req)).kind, "list")
    return releaseMcp({ ...folder("review", { "refs/a.md": "one" }), version: 1 })(event)
  })
  .post("/elsewhere", async event => (await event.req.text()).length)

const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  app.request("https://everyplace.test" + path, { method: "POST", body, duplex: "half", headers: { "content-type": "application/json", ...headers } } as RequestInit)
const declared = (path: string, text: string) => post(path, text, { "content-length": String(Buffer.byteLength(text)) })
/** A body sent in 64 KB chunks with no declared length. `sent` counts what was read from it. */
function chunked(bytes: number) {
  const source = { sent: 0, body: undefined as unknown as ReadableStream }
  source.body = new ReadableStream({
    pull(controller) {
      if (source.sent >= bytes) return controller.close()
      const size = Math.min(65_536, bytes - source.sent)
      source.sent += size
      controller.enqueue(new Uint8Array(size).fill(32))
    },
  })
  return source
}

test("an API request over 5 MB gets 413, by its declared length or once its chunks pass it", async () => {
  handled = 0
  for (const path of ["/api/skills", "/api/telemetry", "/api/auth/sign-in/email", "/api/mcp", "/api/unknown"])
    assert.equal((await declared(path, " ".repeat(limit + 1))).status, 413, path)
  assert.equal(handled, 0, "a declared length is refused before any other handler")
  const small = chunked(limit)
  assert.equal((await post("/api/telemetry", small.body)).status, 413)
  assert.ok(small.sent < 4 * 65_536, `small route read ${small.sent} bytes`)

  const hook = chunked(limit)
  assert.equal((await post("/api/hooks/id/token", hook.body)).status, 413)
  assert.ok(hook.sent <= 4 * 65_536, `webhook read ${hook.sent} bytes`)

  const source = chunked(limit * 4)
  assert.equal((await post("/api/skills", source.body)).status, 413)
  assert.ok(source.sent < limit + 4 * 65_536, `read ${source.sent} bytes`)
  for (const path of ["/api/auth/sign-in/email", "/api/mcp", "/api/services", "/api/device/unpair", "/api/device/cua", "/api/device/skills-only"])
    assert.equal((await post(path, chunked(limit + 1).body)).status, 413, path)
  // Only the API has this limit.
  assert.equal(await (await declared("/elsewhere", " ".repeat(limit + 1))).json(), limit + 1)
})

test("requests within 5 MB, smaller route limits, sign-in and MCP work as before", async () => {
  // The largest folder a skill can have, with every character escaped: 3 MB of JSON for 512 KB of text.
  const text = "\u0001".repeat(255_000)
  const { body } = folder("large")
  const large = JSON.stringify({ action: "publish", name: "large", body: body + text, files: { "a.md": text } })
  assert.ok(large.length > 3_000_000)
  const accepted = await declared("/api/skills", large)
  assert.deepEqual([accepted.status, await accepted.json()], [200, { name: "large" }])
  assert.equal((await post("/api/skills", new Blob([large]).stream())).status, 200)
  const exact = JSON.stringify({ action: "list" }).padEnd(limit)
  assert.equal((await declared("/api/skills", exact)).status, 200)

  const over = JSON.stringify({ a: "x".repeat(600) })
  assert.equal((await declared("/api/telemetry", over)).status, 413)
  assert.equal((await post("/api/telemetry", new Blob([over]).stream())).status, 413)
  assert.deepEqual(await (await declared("/api/telemetry", "{\"a\":1}")).json(), { got: { a: 1 } })

  const account = { email: "a@example.test", password: "a-long-password", name: "A" }
  const signedUp = await declared("/api/auth/sign-up/email", JSON.stringify(account))
  assert.equal(signedUp.status, 200)
  const signedIn = await post("/api/auth/sign-in/email", new Blob([JSON.stringify(account)]).stream())
  assert.equal(signedIn.status, 200)
  const cookie = signedIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ")
  const session = await app.request("https://everyplace.test/api/auth/get-session", { headers: { cookie } })
  assert.equal((await session.json()).user.email, account.email)

  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list" })
  const headers = { accept: "application/json, text/event-stream" }
  const listed = await post("/api/mcp", new Blob([rpc]).stream(), headers)
  assert.equal((await post("/api/mcp", rpc, { ...headers, "content-length": String(rpc.length) })).status, 200)
  assert.equal(listed.status, 200)
  assert.match(await listed.text(), /skill:\/\/review\/refs\/a\.md/)
})
