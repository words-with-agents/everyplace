import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Monid's skill at monid-ai/plugins a420700675 documents an optional `workspaceId` on every MCP tool.
// The skill always sends it to monid_list_resources, so these strict schemas require it there.
const Inputs: Record<string, v.GenericSchema> = {
  monid_list_workspaces: v.strictObject({}),
  monid_list_resources: v.strictObject({ workspaceId: v.pipe(v.string(), v.minLength(1)) }),
}
const exampleAlias = "monid-work"
const READS = ["monid_list_workspaces", "monid_list_resources"].map(name => `${exampleAlias}.${name}`)
const unavailable = { isError: true, content: [{ type: "text", text: "Tool unavailable. Search this profile for allowed reads." }] }

const skill = readFileSync("plugins/everyplace/skills/monid-reads/SKILL.md", "utf8")
const blocks = (tag: string) => [...skill.matchAll(new RegExp("```" + tag + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)
const examples = blocks("json call").map(text => JSON.parse(text) as { path: string, input: Record<string, unknown> })
const allowed = [...blocks("sh gateway")[0]!.matchAll(/--allow "([^"]+)"/g)].map(match => match[1]!.replace("${server}", exampleAlias))
const chosen = examples[1]!.input.workspaceId as string

// Synthetic accounts. IDs, slugs and resources are invented.
type Account = { workspaces: { workspaceId: string, slug: string | null }[], resources: Record<string, { resourceId: string, provider: string, resourceType: string, state: string, displayName: string }[]> }
const one: Account = {
  workspaces: [{ workspaceId: chosen, slug: "example" }, { workspaceId: "org_other", slug: null }],
  resources: {
    [chosen]: [{ resourceId: "res_1", provider: "agentmail", resourceType: "inbox", state: "ACTIVE", displayName: "Inbox" }],
    org_other: [{ resourceId: "res_9", provider: "saperly", resourceType: "phone", state: "ACTIVE", displayName: "Phone" }],
  },
}
const another: Account = { workspaces: [{ workspaceId: "org_elsewhere", slug: "example" }], resources: { org_elsewhere: [] } }

// A Codex app-server with one signed-in Monid connection. Like Monid, a call without workspaceId
// fails when the sign-in reaches several workspaces, and a workspace outside the sign-in is forbidden.
function profile(t: TestContext, account: Account, missing: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "monid-reads-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const read = { readOnlyHint: true, destructiveHint: false }
  const annotations: Record<string, object> = {
    monid_list_workspaces: read, monid_list_resources: read,
    monid_run: { readOnlyHint: false, destructiveHint: false }, monid_release_resource: { readOnlyHint: false, destructiveHint: true },
  }
  const tools = Object.fromEntries(Object.entries(annotations).filter(([name]) => !missing.includes(name))
    .map(([name, hints]) => [name, { name, description: "Monid " + name, annotations: hints,
      inputSchema: { type: "object", properties: { workspaceId: { type: "string" } } } }]))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const account = ${JSON.stringify(account)}
const fail = text => ({ content: [{ type: "text", text }], isError: true })
const answer = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value })
function handle(tool, input) {
  if (tool === "monid_list_workspaces") return answer({ workspaces: account.workspaces })
  if (tool !== "monid_list_resources") { fs.appendFileSync("writes", tool + "\\n"); return answer({ ok: true }) }
  if (!input.workspaceId && account.workspaces.length > 1) return fail("You belong to multiple workspaces. Pass workspaceId.")
  const workspaceId = input.workspaceId ?? account.workspaces[0].workspaceId
  if (!account.workspaces.some(w => w.workspaceId === workspaceId)) return fail("FORBIDDEN")
  return answer({ items: account.resources[workspaceId] })
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [{ name: ${JSON.stringify(exampleAlias)}, runtimeStatus: "connected",
    authStatus: "oAuth", httpOrigin: "https://mcp.monid.ai", environmentId: "local", tools: ${JSON.stringify(tools)} }] }
  else if (method === "mcpServer/tool/call") {
    fs.appendFileSync("calls", JSON.stringify({ tool: params.tool, input: params.arguments }) + "\\n")
    result = handle(params.tool, params.arguments)
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const lines = (file: string) => existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").trim().split("\n") : []
  const gateway = async (requests: object[], allow = allowed) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...allow.flatMap(path => ["--allow", path])]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: "/wrong" }, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line).result)
  }
  return {
    gateway,
    calls: () => lines("calls").map(line => JSON.parse(line) as { tool: string, input: Record<string, unknown> }),
    writes: () => lines("writes"),
  }
}
const tool = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const call = (name: string, input: object) => tool("call", { path: `${exampleAlias}.${name}`, input })
const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text)

test("the skill grants two reads and always names the workspace for resources", () => {
  assert.deepEqual(allowed, READS)
  assert.deepEqual(examples.map(example => example.path), READS)
  assert.equal(blocks("json execute").length, 0)
  for (const { path, input } of examples) v.parse(Inputs[path.slice(exampleAlias.length + 1)]!, input)
  for (const missing of [{}, { workspaceId: "" }]) assert.equal(v.safeParse(Inputs.monid_list_resources!, missing).success, false)
})

test("the skill's examples list resources in the chosen workspace only", async t => {
  const { gateway, calls, writes } = profile(t, one)
  const [search, describedWorkspaces, describedResources, ...results] = await gateway([
    tool("search", {}),
    ...READS.map(path => tool("describe", { path })),
    ...examples.map(example => tool("call", example)),
  ])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  assert.ok(parsed(describedWorkspaces).inputSchema)
  assert.ok("workspaceId" in parsed(describedResources).inputSchema.properties)
  for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
  const [workspaces, resources] = results.map(parsed)
  assert.deepEqual(workspaces.workspaces.map((w: { workspaceId: string }) => w.workspaceId), [chosen, "org_other"])
  assert.deepEqual(resources.items.map((r: { resourceId: string }) => r.resourceId), ["res_1"])
  assert.deepEqual(calls().map(({ input }) => input.workspaceId), [undefined, chosen])
  assert.deepEqual(writes(), [])
})

test("the workspace list is available without the resource read", async t => {
  const { gateway, calls } = profile(t, one, ["monid_list_resources"])
  const workspaceExample = examples[0]!
  const [search, described, listed] = await gateway([
    tool("search", {}),
    tool("describe", { path: workspaceExample.path }),
    tool("call", workspaceExample),
  ])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), [workspaceExample.path])
  assert.ok(parsed(described).inputSchema)
  assert.deepEqual(parsed(listed), { workspaces: one.workspaces })
  assert.deepEqual(calls(), [{ tool: "monid_list_workspaces", input: {} }])
})

test("an ambiguous call without workspaceId fails instead of reading some workspace", async t => {
  const { gateway } = profile(t, one)
  const [unscoped] = await gateway([call("monid_list_resources", {})])
  assert.deepEqual(unscoped.content[0].text, "Read 1 failed. No further calls were made.")
})

test("unavailable reads stay unavailable and nothing else is reachable", async t => {
  const { gateway, calls, writes } = profile(t, one, ["monid_list_resources"])
  const extra = ["monid_run", "monid_release_resource"].map(name => `${exampleAlias}.${name}`)
  const [search, described, listed, ...refused] = await gateway([
    tool("search", {}),
    tool("describe", { path: `${exampleAlias}.monid_list_resources` }),
    call("monid_list_resources", { workspaceId: chosen }),
    ...extra.map(path => tool("call", { path, input: { workspaceId: chosen, resourceId: "res_1" } })),
  ], [...allowed, ...extra])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), [`${exampleAlias}.monid_list_workspaces`])
  assert.deepEqual(described, unavailable)
  assert.deepEqual(listed, unavailable)
  assert.deepEqual(refused, [unavailable, unavailable])
  assert.deepEqual(calls(), [])
  assert.deepEqual(writes(), [])
})

test("a workspace outside the sign-in fails and stops the batch", async t => {
  const { gateway, calls } = profile(t, one)
  const [single, batch] = await gateway([
    call("monid_list_resources", { workspaceId: "org_missing" }),
    tool("execute", { calls: [
      { path: `${exampleAlias}.monid_list_resources`, input: { workspaceId: "org_missing" } },
      { path: `${exampleAlias}.monid_list_resources`, input: { workspaceId: chosen } },
    ] }),
  ])
  for (const result of [single, batch]) assert.equal(result.content[0].text, "Read 1 failed. No further calls were made.")
  assert.deepEqual(calls().map(c => c.input.workspaceId), ["org_missing", "org_missing"])
})

test("a workspace from one profile is not readable through another profile with the same slug", async t => {
  const a = profile(t, one)
  const b = profile(t, another)
  const [foreign, own] = await b.gateway([
    call("monid_list_resources", { workspaceId: chosen }),
    call("monid_list_resources", { workspaceId: "org_elsewhere" }),
  ])
  assert.equal(foreign.isError, true)
  assert.deepEqual(parsed(own), { items: [] })
  assert.deepEqual(a.calls(), [])
})
