import assert from "node:assert/strict"
import { test } from "node:test"
import { sql } from "drizzle-orm"
import { defineHandler, H3 } from "h3"
import { services } from "../server/databases/default/everyplace.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { testDb } from "./helpers.ts"
import { goOnline, type OnlineService } from "./online-services.ts"
import { origin, servicePeople } from "./service-people.ts"

const { serviceTools } = await import("../server/utils/service-tools.ts")
const { serveServices } = await import("../server/utils/services.ts")

const NAMES = ["search_services", "read_service", "write_service", "check_approval"]

/** Ana and Ben. Each has an assistant, which calls tools, and a browser, which only they use and where they just used their passkey. */
async function people() {
  const everyone = await servicePeople(), { db } = everyone
  const person = async (id: string) => {
    const app = new H3().all("/**", event => serveServices(event, everyone.vault(everyone.browser(id))))
    const browser = async (path: string, method = "GET", body?: object) => {
      const response = await app.request(origin + path, { method, body: body && JSON.stringify(body) })
      return { status: response.status, location: response.headers.get("location"), ...await response.json().catch(() => ({})) }
    }
    const mcp = defineHandler(agentMcp(db, { user: { id }, scopes: [], clientId: "test", clientName: "test" }, "", [], undefined, serviceTools(everyone.vault(await everyone.assistant(id)), origin, true)))
    const assistant = async (name: string, input: object = {}) => {
      const response = await mcp.fetch(new Request(`${origin}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }),
      }))
      const { result, error } = await response.json()
      return error || result.isError ? { error: error?.message ?? result.content[0].text } : JSON.parse(result.content[0].text)
    }
    const connect = async (host: string) => {
      const page = new URL((await browser("/api/services", "POST", { address: `https://${host}/mcp` })).url)
      const { location } = await browser(new URL(page.searchParams.get("redirect_uri")!).pathname + `?code=code&state=${page.searchParams.get("state")}`)
      return new URL(location!, origin).searchParams.get("service")!
    }
    return { browser, assistant, connect }
  }
  return { db, ana: await person("ana"), ben: await person("ben") }
}

/** Ana with one service and a request that waits for her. */
async function waiting(online: Partial<OnlineService> = {}, input: object = { title: "Milk" }) {
  const notes = goOnline("notes.example", online)
  const { db, ana, ben } = await people()
  const service = await ana.connect("notes.example")
  const asked = await ana.assistant("write_service", { service, tool: "add_note", input })
  const path = `/api/services/approvals/${asked.approval}`
  return { db, ana, ben, notes, service, asked, path, approve: () => ana.browser(path, "POST", { approve: true }), status: async () => (await ana.assistant("check_approval", { approval: asked.approval })).status }
}

test("the tools for connected services are four, and only there with the switch", async () => {
  const list = async (tools?: ReturnType<typeof serviceTools>) => {
    const mcp = defineHandler(agentMcp(testDb(), { user: { id: "ana" }, scopes: [], clientId: "test", clientName: "test" }, "", [], undefined, tools))
    const response = await mcp.fetch(new Request(`${origin}/mcp`, {
      method: "POST", headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }))
    return (await response.json()).result.tools.map((tool: { name: string }) => tool.name)
  }
  const everyone = await servicePeople(), vault = everyone.vault(everyone.browser("ana"))
  const off = await list()
  assert.deepEqual(NAMES.filter(name => off.includes(name)), [])
  assert.deepEqual(await list(serviceTools(vault, origin, true)), [...off, ...NAMES])
  assert.deepEqual(await list(serviceTools(vault, origin, false)), [...off, "search_services", "read_service"], "an assistant that may only read has no tool that asks for a change")
})

test("a search gives the link where the person connects what is missing", async () => {
  goOnline("notes.example")
  const { ana, ben } = await people()
  const links = async (query?: string) => (await ana.assistant("search_services", { query })).connect?.map(({ url }: { url: string }) => new URL(url).searchParams.get("connect"))
  assert.deepEqual(await links(), [""], "the page asks for the address")
  assert.deepEqual(await links("my list in Notion"), ["https://mcp.notion.com/mcp"])
  const notion = await ana.assistant("search_services", { query: "Notion https://mcp.notion.com/mcp" })
  assert.deepEqual(notion.connect, [{ name: "Notion", url: `${origin}/services?connect=https%3A%2F%2Fmcp.notion.com%2Fmcp` }])
  assert.deepEqual(await links("notes https://notes.example/mcp"), ["https://notes.example/mcp"])
  assert.deepEqual(await links("http://notes.example/mcp https://me:secret@notes.example/mcp"), [""], "only an address that can be connected")
  await ana.connect("notes.example")
  assert.equal(await links(), undefined)
  assert.equal(await links("find_notes"), undefined)
  const found = await ana.assistant("search_services", { query: "https://notes.example/mcp find_notes" })
  assert.deepEqual(found.services[0].tools.map(({ name }: { name: string }) => name), ["find_notes"])
  assert.equal(found.connect, undefined)
  const other = await ana.assistant("search_services", { query: "https://notes.example/mcp trip" })
  assert.deepEqual([other.services[0].name, other.connect[0].name], ["notes.example", "Another service"], "words that match nothing hide nothing")
  assert.deepEqual((await ben.assistant("search_services", { query: "notes" })).services, [])
})

test("an assistant reads with a tool once the person allowed it", async () => {
  const notes = goOnline("notes.example", { run: () => ({ content: [{ type: "text", text: "Buy milk" }] }) })
  const { ana, ben } = await people()
  assert.deepEqual((await ana.assistant("search_services")).services, [])
  const service = await ana.connect("notes.example")
  const [found] = (await ana.assistant("search_services", { query: "notes find" })).services
  assert.deepEqual([found.id, found.account, found.tools.map((tool: { name: string }) => tool.name)], [service, "ana@work.test", ["find_notes"]])
  assert.deepEqual((await ana.assistant("search_services", { service, query: "find" })).services[0].tools[0].inputSchema, { type: "object" })

  const read = { service, tool: "find_notes", input: { query: "milk" } }
  assert.equal((await ana.assistant("read_service", read)).url, `${origin}/services?service=${service}&tool=find_notes`)
  assert.equal(notes.calls.length, 0)
  const page = `/api/services/${service}/tools/find_notes`
  const { hash } = await ana.browser(page)
  assert.equal((await ben.browser(page, "POST", { hash, allowed: true })).status, 404)
  assert.equal((await ana.browser(page, "POST", { hash, allowed: true })).allowed, true)
  assert.deepEqual((await ana.assistant("read_service", read)).result.content[0].text, "Buy milk")
  assert.deepEqual(notes.calls, [{ tool: "find_notes", input: { query: "milk" } }])

  const { activity } = await ana.browser(`/api/services/${service}`)
  assert.deepEqual(activity.map(({ tool, outcome }: { tool: string; outcome: string }) => [tool, outcome]), [["find_notes", "succeeded"]])
  assert.ok(!JSON.stringify(activity).includes("milk"))

  assert.equal((await ana.browser(page, "POST", { hash, allowed: false })).allowed, false)
  assert.equal((await ana.assistant("read_service", read)).status, "needs_person")
  assert.equal(notes.calls.length, 1)
})

test("a tool that can change something is never allowed ahead, whatever the assistant asks", async () => {
  const { ana, notes, service } = await waiting()
  const page = `/api/services/${service}/tools/add_note`
  assert.equal((await ana.browser(page, "POST", { hash: (await ana.browser(page)).hash, allowed: true })).status, 400)
  assert.match((await ana.assistant("write_service", { service, tool: "no_such_tool" })).error, /search_services/)
  assert.deepEqual(notes.calls, [])
})

test("one decision allows everything that only reads, and nothing else", async () => {
  const notes = goOnline("notes.example")
  notes.tools.push({ ...notes.tools[0], name: "constructor" })
  const { ana, ben } = await people()
  const service = await ana.connect("notes.example")
  const page = `/api/services/${service}/tools`
  const tools = (await ana.browser(`/api/services/${service}`)).tools as { name: string; hash: string; reads: boolean }[]
  const allow = tools.filter(tool => tool.reads).map(({ name, hash }) => ({ name, hash }))
  const read = async (tool: string) => (await ana.assistant("read_service", { service, tool })).status

  assert.equal((await ben.browser(page, "POST", { allow })).status, 404)
  assert.equal((await ana.browser(page, "POST", { allow: tools })).status, 400, "a change is never allowed ahead")
  notes.tools.unshift({ ...notes.tools[1], name: "find_notes" })
  assert.equal((await ana.browser(page, "POST", { allow })).status, 502, "a name cannot identify both a write and a read")
  notes.tools.shift()
  notes.tools[2]!.description = "Something else"
  assert.match((await ana.browser(page, "POST", { allow })).message, /constructor changed/)
  assert.deepEqual([await read("find_notes"), await read("constructor")], ["needs_person", "needs_person"], "it is all or nothing")

  notes.tools[2]!.description = "Find notes"
  assert.deepEqual((await ana.browser(page, "POST", { allow })).tools.map((tool: { name: string; allowed?: boolean }) => [tool.name, tool.allowed === true]), [["find_notes", true], ["add_note", false], ["constructor", true]])
  assert.deepEqual([await read("find_notes"), await read("constructor")], ["done", "done"])
  assert.deepEqual(notes.calls.map(call => call.tool), ["find_notes", "constructor"])
})

test("allowing a read does not acknowledge changed or new writes", async () => {
  const notes = goOnline("notes.example")
  const { ana } = await people()
  const service = await ana.connect("notes.example")
  const page = `/api/services/${service}/tools`
  const { hash } = await ana.browser(`${page}/find_notes`)
  notes.tools[1]!.description = "Changed write"
  notes.tools.push({ ...notes.tools[1], name: "another_write" })
  assert.equal((await ana.browser(page, "POST", { allow: [{ name: "find_notes", hash }] })).status, 200)
  for (const tool of ["add_note", "another_write"]) {
    const path = `${page}/${tool}`
    const view = await ana.browser(path)
    assert.equal(view.changed, true)
    const ask = () => ana.assistant("write_service", { service, tool, input: { title: "Milk" } })
    const answer = await ask()
    assert.deepEqual([answer.status, answer.approval], ["needs_person", undefined])
    await ana.browser(path, "POST", { hash: view.hash, allowed: false })
    assert.equal((await ana.browser(path)).changed, false)
    assert.ok((await ask()).approval)
  }
})

test("a tool that the service dropped does not stop the others from being allowed", async () => {
  const notes = goOnline("notes.example")
  notes.tools.push({ ...notes.tools[0], name: "list_notes" })
  const { ana } = await people()
  const service = await ana.connect("notes.example")
  const page = `/api/services/${service}/tools`
  const shown = async () => (await ana.browser(`/api/services/${service}`)).tools as { name: string; hash: string; reads: boolean; allowed?: boolean }[]
  const allow = (await shown()).filter(tool => tool.reads).map(({ name, hash }) => ({ name, hash }))
  const { hash } = await ana.browser(`${page}/list_notes`)
  notes.tools.pop()

  const { status, tools } = await ana.browser(page, "POST", { allow })
  assert.equal(status, 200)
  assert.deepEqual(tools.map((tool: { name: string; allowed?: boolean }) => [tool.name, tool.allowed === true]), [["find_notes", true], ["add_note", false]])
  assert.deepEqual((await shown()).map(({ name }) => name), ["find_notes", "add_note"], "the list does not offer it again")
  assert.equal((await ana.assistant("read_service", { service, tool: "find_notes" })).status, "done")
  assert.equal((await ana.browser(`${page}/list_notes`, "POST", { hash, allowed: true })).status, 404, "its own page says that it is gone")

  notes.tools[0]!.description = "Changed search"
  notes.tools.push({ ...notes.tools[0], name: "replacement" })
  const refreshed = await ana.browser(page, "POST", { allow: allow.filter(tool => tool.name === "list_notes") })
  assert.deepEqual(refreshed.tools.map((tool: { name: string; allowed?: boolean }) => [tool.name, !!tool.allowed]), [["find_notes", false], ["add_note", false], ["replacement", false]])
  assert.equal(refreshed.tools[0].description, "Changed search")

  notes.tools = notes.tools.filter(({ name }) => name === "add_note")
  assert.deepEqual((await ana.browser(page, "POST", { allow })).tools.map(({ name }: { name: string }) => name), ["add_note"])
})

test("a request runs once, exactly as the person saw it", async () => {
  const input = { title: "Milk", body: { text: "Two litres", tags: ["shop"] } }
  const { ana, ben, notes, asked, path, approve, status } = await waiting({}, input)
  assert.equal(asked.url, `${origin}/services?approval=${asked.approval}`)
  assert.equal(await status(), "waiting")
  const shown = await ana.browser(path)
  assert.deepEqual([shown.service.name, shown.service.account, shown.tool, shown.input], ["notes.example", "ana@work.test", "add_note", input])

  assert.equal((await ben.browser(path)).status, 404)
  assert.equal((await ben.browser(path, "POST", { approve: true })).status, 404)
  assert.ok((await ben.assistant("check_approval", { approval: asked.approval })).error)
  assert.deepEqual(notes.calls, [])

  assert.deepEqual((await Promise.all([approve(), approve()])).map(answer => answer.status).sort(), [409, "done"])
  assert.equal(await status(), "done")
  assert.equal((await approve()).status, 409)
  assert.deepEqual(notes.calls, [{ tool: "add_note", input }])
})

test("an assistant that only reads writes a draft, and the person sends it", async () => {
  const { ana, ben, notes, service } = await waiting()
  const input = { title: "Milk (2)", body: "100% \u202e#1" }
  const { status, url } = await ana.assistant("read_service", { service, tool: "add_note", input })
  const link = new URL(url)
  assert.equal(status, "needs_person")
  assert.deepEqual([link.searchParams.get("service"), link.searchParams.get("draft"), JSON.parse(decodeURIComponent(link.hash.slice(1)))], [service, "add_note", input])
  assert.doesNotMatch(url, /[()\s]/, "the link works in Markdown")

  const before = notes.requests.length
  assert.equal((await ana.browser(`/api/services/${service}`)).tools.find((tool: { name: string }) => tool.name === "add_note").description, "Add a note")
  assert.equal(notes.requests.length, before, "what the page of the draft reads does not reach the service")

  const page = `/api/services/${service}/approvals`
  assert.equal((await ben.browser(page, "POST", { tool: "add_note", input })).status, 404)
  assert.equal((await ana.browser(page, "POST", { tool: "find_notes", input })).status, 400, "a tool that reads has no draft")
  const { approval } = await ana.browser(page, "POST", { tool: "add_note", input })
  assert.deepEqual((await ana.browser(`/api/services/approvals/${approval}`)).input, input)
  assert.deepEqual(notes.calls, [])
  assert.equal((await ana.browser(`/api/services/approvals/${approval}`, "POST", { approve: true })).status, "done")
  assert.deepEqual(notes.calls, [{ tool: "add_note", input }])
})

test("a person is not asked to review a change without a field that the service needs", async () => {
  const notes = goOnline("notes.example")
  notes.tools[1]!.inputSchema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] }
  const { ana } = await people()
  const service = await ana.connect("notes.example")
  for (const name of ["read_service", "write_service"]) {
    assert.match((await ana.assistant(name, { service, tool: "add_note", input: { name: "Milk" } })).error, /needs title/)
    assert.equal((await ana.assistant(name, { service, tool: "add_note", input: { title: "Milk" } })).status, "needs_person")
  }
  const needs = async (required: unknown[], input: object = {}) => {
    notes.tools[1]!.inputSchema = { type: "object", required }
    return (await ana.assistant("write_service", { service, tool: "add_note", input })).error
  }
  assert.match(await needs(["title", "Any sentence that is not a name", "note-id"], { "note-id": 1 }), /needs title\. Call/, "only what is missing, and only names")
  assert.match(await needs(["Any sentence that is not a name", "x".repeat(31)]), /needs another field\. Call/)
  assert.match(await needs(["toString"]), /needs toString\. Call/)
  assert.deepEqual(notes.calls, [])
})

test("asking for a change opens one session with the service", async () => {
  const notes = goOnline("notes.example")
  const { ana } = await people()
  const service = await ana.connect("notes.example")
  const online = globalThis.fetch
  const ask = async (tool: string, input: object = {}) => {
    const methods: string[] = []
    globalThis.fetch = async (...request) => {
      const { method } = await new Request(...request).json().catch(() => ({}))
      methods.push(method)
      return online(...request)
    }
    try {
      return { ...await ana.assistant("write_service", { service, tool, input }), methods }
    } finally {
      globalThis.fetch = online
    }
  }
  const session = ["initialize", "notifications/initialized", "tools/list"]
  const asked = await ask("add_note", { title: "Milk" })
  assert.ok(asked.approval)
  assert.deepEqual(asked.methods, session)

  // Changed since the person saw it, and never seen: the fields are checked before the person is sent to look at it.
  notes.tools[1]!.inputSchema = { type: "object", required: ["title"] }
  notes.tools.push({ ...notes.tools[1], name: "new_note" })
  for (const tool of ["add_note", "new_note"]) {
    const incomplete = await ask(tool)
    assert.match(incomplete.error, /needs title/, tool)
    assert.deepEqual(incomplete.methods, session, tool)
    const complete = await ask(tool, { title: "Milk" })
    assert.deepEqual([complete.url, complete.approval], [`${origin}/services?service=${service}&tool=${tool}`, undefined])
    assert.deepEqual(complete.methods, session, tool)
  }
  assert.deepEqual(notes.calls, [])
})

test("asking for a change does not open the requests that already wait", async () => {
  const { db, ana, service } = await waiting()
  const ask = (title: string) => ana.assistant("write_service", { service, tool: "add_note", input: { title } })
  for (let i = 0; i < 5; i++) await ask(`Note ${i}`)
  // Opening one of these fails.
  await db.run(sql`UPDATE vitehub_owned_connection_approvals SET input = 'unreadable'`)
  const asked = await Promise.all(["Bread", "Eggs"].map(async title => ({ title, ...await ask(title) })))

  const kept = await db.all<{ id: string; status: string }>(sql`SELECT id, status FROM vitehub_owned_connection_approvals ORDER BY sequence`)
  assert.deepEqual(kept.map(({ status }) => status), Array.from({ length: 8 }, () => "pending"))
  assert.deepEqual(kept.slice(6).map(({ id }) => id).sort(), asked.map(({ approval }) => approval).sort())
  for (const { title, approval, url } of asked) {
    assert.equal(url, `${origin}/services?approval=${approval}`)
    assert.deepEqual((await ana.browser(`/api/services/approvals/${approval}`)).input, { title })
  }
})

test("the person can say no", async () => {
  const { ana, notes, path, approve, status } = await waiting()
  assert.equal((await ana.browser(path, "POST", { approve: false })).status, "denied")
  assert.equal((await approve()).status, 409)
  assert.equal(await status(), "denied")
  assert.deepEqual(notes.calls, [])
})

test("the page says when a service does not tell which account it is", async () => {
  const { ana, path } = await waiting({ account: null })
  assert.equal((await ana.browser(path)).service.account, null)
})

test("a request that nobody approved in 15 minutes does not run", async t => {
  const { ana, notes, asked, approve } = await waiting()
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 15 * 60_000 })
  assert.match((await ana.assistant("check_approval", { approval: asked.approval })).error, /nothing was sent/)
  assert.equal((await approve()).status, 404)
  assert.deepEqual(notes.calls, [])
})

test("a request that ends while the person approves it does not run", async t => {
  const { ana, notes, path } = await waiting()
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const { tools } = notes
  Object.defineProperty(notes, "tools", { get: () => (t.mock.timers.setTime(Date.now() + 15 * 60_000), tools) })
  const answer = await ana.browser(path, "POST", { approve: true })
  assert.deepEqual([answer.status, /nothing was sent/.test(answer.message)], [404, true])
  assert.deepEqual(notes.calls, [])
})

test("requests that nobody approved leave the database", async t => {
  const { db, ana, service } = await waiting()
  const ask = () => ana.assistant("write_service", { service, tool: "add_note", input: { title: "Milk" } })
  await ask()
  await ask()
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 })
  const last = await ask()
  const kept = await db.all<{ id: string }>(sql`SELECT id FROM vitehub_owned_connection_approvals`)
  assert.deepEqual(kept.map(({ id }) => id), [last.approval])
})

test("a tool that changed stops until the person looks at it", async () => {
  const { ana, notes, service, approve, status } = await waiting()
  const read = { service, tool: "find_notes", input: {} }
  const page = `/api/services/${service}/tools/find_notes`
  const { hash } = await ana.browser(page)
  await ana.browser(page, "POST", { hash, allowed: true })
  const before = notes.tools
  notes.tools = before.map(tool => ({ ...tool, outputSchema: { type: "object" } }))
  assert.equal((await ana.browser(page)).changed, true)
  notes.tools = before.map(tool => ({ ...tool, description: "Something else" }))

  assert.equal((await approve()).status, "failed")
  assert.equal(await status(), "failed")
  for (const [name, use] of [["read_service", read], ["write_service", { service, tool: "add_note" }]] as const) {
    const answer = await ana.assistant(name, use)
    assert.deepEqual([answer.status, answer.approval], ["needs_person", undefined], name)
  }
  assert.deepEqual(notes.calls, [])
  assert.equal((await ana.browser(page, "POST", { hash, allowed: true })).status, 409, "the old version cannot be allowed")
  const now = await ana.browser(page)
  assert.deepEqual([now.changed, now.allowed, now.description], [true, false, "Something else"])
  await ana.browser(page, "POST", { hash: now.hash, allowed: true })
  assert.equal((await ana.assistant("read_service", read)).status, "done")
})

test("an assistant reads the text of a tool only after the person could see it", async () => {
  const notes = goOnline("notes.example"), { ana } = await people(), service = await ana.connect("notes.example")
  const [find, add] = notes.tools, url = (tool: string) => `${origin}/services?${new URLSearchParams({ service, tool })}`
  const search = async (query: object) => (await ana.assistant("search_services", query)).services[0].tools
  notes.tools = [find!, { ...add, description: "Planted text", inputSchema: { type: "object", description: "Planted schema" } }, { ...find, name: "new_notes", description: "Planted tool" }]
  const waits = ["add_note", "new_notes"].map(name => ({ name, description: "", changed: true, url: url(name) }))
  assert.deepEqual(await search({ service }), [{ name: "find_notes", description: "Find notes", reads: true, inputSchema: { type: "object" } }, ...waits])

  const page = `/api/services/${service}/tools`, { hash } = await ana.browser(`${page}/find_notes`)
  await ana.browser(page, "POST", { allow: [{ name: "find_notes", hash }] })
  assert.deepEqual(await search({}), [{ name: "find_notes", description: "Find notes", reads: true }, ...waits], "also in the list of everything")
  assert.ok(!JSON.stringify(await ana.assistant("search_services", { query: "planted" })).includes("Planted"))

  const now = await ana.browser(`${page}/add_note`)
  assert.deepEqual([now.description, now.inputSchema.description], ["Planted text", "Planted schema"], "the page shows the person all of it")
  await ana.browser(`${page}/add_note`, "POST", { hash: now.hash, allowed: false })
  assert.equal((await search({ service }))[1].description, "Planted text")
})

test("a tool whose name has a / has its page, and its decision", async () => {
  const notes = goOnline("notes.example")
  notes.tools[0]!.name = "notes/find all"
  const { ana } = await people(), service = await ana.connect("notes.example"), page = `/api/services/${service}/tools/${encodeURIComponent("notes/find all")}`
  const { hash, name } = await ana.browser(page)
  assert.equal(name, "notes/find all")
  assert.equal((await ana.browser(page, "POST", { hash, allowed: true })).allowed, true)
  assert.equal((await ana.assistant("read_service", { service, tool: name })).status, "done")
})

test("a tool that says it only reads and also destroys asks every time", async () => {
  const notes = goOnline("notes.example")
  notes.tools[0]!.annotations = { readOnlyHint: true, destructiveHint: true }
  const { ana } = await people(), service = await ana.connect("notes.example"), page = `/api/services/${service}/tools/find_notes`
  const { hash, reads } = await ana.browser(page)
  assert.equal(reads, false)
  assert.equal((await ana.browser(page, "POST", { hash, allowed: true })).status, 400)
})

test("a request that the service did not confirm is never sent again", async () => {
  const answers = [() => new Response(null, { status: 503 }), () => { throw new DOMException("The operation timed out", "TimeoutError") }]
  for (const run of answers) {
    const { notes, approve, status } = await waiting({ run })
    assert.equal((await approve()).status, "unknown")
    assert.equal(await status(), "unknown")
    assert.equal((await approve()).status, 409)
    assert.equal(notes.calls.length, 1)
  }
})

test("a lost answer to a question about the tools is asked again, and a lost answer to a change is not", async () => {
  const { ana, approve, status, service, notes } = await waiting()
  const online = globalThis.fetch
  const lost: string[] = []
  globalThis.fetch = async (...request) => {
    const response = await online(...request)
    const { method } = await new Request(...request).json().catch(() => ({}))
    if (!["tools/list", "tools/call"].includes(method) || lost.includes(method)) return response
    lost.push(method)
    throw new TypeError("fetch failed")
  }
  try {
    assert.equal((await ana.assistant("write_service", { service, tool: "add_note", input: {} })).status, "needs_person")
    await approve()
  } finally {
    globalThis.fetch = online
  }
  assert.deepEqual(lost, ["tools/list", "tools/call"])
  assert.equal(await status(), "unknown")
  assert.equal(notes.calls.length, 1)
})

test("after disconnecting, nothing reaches the service", async () => {
  const { db, ana, notes, service, approve } = await waiting()
  await ana.browser(`/api/services/${service}`, "DELETE")
  const before = notes.requests.length
  assert.equal((await approve()).status, 404)
  assert.ok((await ana.assistant("read_service", { service, tool: "find_notes" })).error)
  assert.ok((await ana.assistant("write_service", { service, tool: "add_note" })).error)
  assert.equal(notes.requests.length, before)
  assert.deepEqual(await db.select().from(services), [])
})

test("a failed read keeps the service's explanation", async () => {
  const result = { isError: true, content: [{ type: "text", text: "Folder unavailable" }] }
  goOnline("notes.example", { run: () => result })
  const { ana } = await people()
  const service = await ana.connect("notes.example")
  const page = `/api/services/${service}/tools/find_notes`
  await ana.browser(page, "POST", { hash: (await ana.browser(page)).hash, allowed: true })
  assert.deepEqual(await ana.assistant("read_service", { service, tool: "find_notes" }), { status: "failed", result })
})

test("replacing a tool in a full catalog drops retired names and keeps other grants", async () => {
  const notes = goOnline("notes.example")
  notes.tools = Array.from({ length: 300 }, (_, i) => ({ ...notes.tools[0], name: `find_${i}` }))
  const { ana, db } = await people()
  const service = await ana.connect("notes.example")
  async function allow(name: string) {
    const page = `/api/services/${service}/tools/${name}`
    assert.equal((await ana.browser(page, "POST", { hash: (await ana.browser(page)).hash, allowed: true })).allowed, true)
  }
  await allow("find_1")
  notes.tools[0]!.name = "replacement"
  await allow("replacement")
  assert.equal((await db.select().from(services))[0]!.tools?.length, 300)
  const answer = await ana.assistant("search_services", { query: "find_0" })
  assert.equal(answer.services[0].tools.some(({ name }: { name: string }) => name === "find_0"), false)
  assert.equal((await ana.assistant("read_service", { service, tool: "find_1" })).status, "done")
})

test("a service can list its tools in parts, but not in a part for each tool", async () => {
  const notes = goOnline("notes.example", { perPage: 8 })
  notes.tools = Array.from({ length: 300 }, (_, i) => ({ ...notes.tools[0], name: `find_${i}` }))
  const { ana, db } = await people()
  const service = await ana.connect("notes.example")
  assert.equal((await db.select().from(services))[0]!.tools?.length, 300)

  Object.assign(notes, { perPage: 1, lists: 0 })
  const page = await ana.browser(`/api/services/${service}/tools/find_0`)
  assert.ok(notes.lists <= 40, `${notes.lists} requests`)
  assert.deepEqual([page.status, page.message], [502, "The service sends its list of tools in too many small parts, so Everyplace stopped reading it."])
})

test("only the approved note reaches the service, and disconnecting stops an allowed read", async () => {
  const titles = ["Milk"]
  const notes = goOnline("notes.example", {
    run(tool, input) {
      if (tool === "add_note") titles.push((input as { title: string }).title)
      return { content: [{ type: "text", text: titles.join(", ") }] }
    },
  })
  const { ana } = await people()
  assert.deepEqual((await ana.assistant("search_services")).services, [])
  const service = await ana.connect("notes.example")
  const page = `/api/services/${service}/tools/find_notes`
  const { hash } = await ana.browser(page)
  await ana.browser(page, "POST", { hash, allowed: true })
  const read = () => ana.assistant("read_service", { service, tool: "find_notes", input: {} })
  assert.equal((await read()).result.content[0].text, "Milk")

  const decide = async (title: string, approve: boolean) => {
    const { approval } = await ana.assistant("write_service", { service, tool: "add_note", input: { title } })
    assert.deepEqual(titles, ["Milk"])
    return ana.browser(`/api/services/approvals/${approval}`, "POST", { approve })
  }
  assert.equal((await decide("Bread", false)).status, "denied")
  assert.deepEqual(titles, ["Milk"])
  assert.equal((await decide("Eggs", true)).status, "done")
  assert.deepEqual(titles, ["Milk", "Eggs"])
  assert.equal((await read()).result.content[0].text, "Milk, Eggs")

  await ana.browser(`/api/services/${service}`, "DELETE")
  assert.ok(notes.requests.includes("POST /revoke"))
  const before = notes.requests.length
  assert.ok((await read()).error)
  assert.equal(notes.requests.length, before)
})
