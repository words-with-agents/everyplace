// An account id names an account and opens nothing, so a granted tool may take and return one. Credentials still stop.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { validateSkillBody } from "../shared/skill-files.ts"
import { one, value } from "./gateway-script.ts"

const rows = [
  { id: 1, accountId: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b", amount: -12.5 },
  { id: 2, account_id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", note: "first line\nsecond \"line\"" },
]
const credentials = {
  token: { token: "4f9a8b7c6d5e4f3a" },
  password: { password: "correct-horse" },
  apiKey: { note: `line\nsk-${"a".repeat(24)}` },
  jwt: { note: `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}` },
  privateKey: { note: "-----BEGIN PRIVATE KEY-----\nabc" },
  account: { note: "acc_12345678" },
}
const request = (name: string, args: object, method = "tools/call") => ({ method, params: { name, arguments: args } })

test("granted calls take and return account ids, and still stop on a credential beside them", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-account-ids-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const endpoint = "https://finance.example/mcp"
  // Each tool answers with the rows, and with the credential its input names.
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const list = { name: "list", description: "List transactions", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { extra: { type: "string" } } } }
const save = { ...list, name: "save", annotations: { readOnlyHint: false, destructiveHint: false } }
const server = { name: "finance", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://finance.example", httpUrl: ${JSON.stringify(endpoint)}, environmentId: "scope", tools: { list, save } }
const credentials = ${JSON.stringify(credentials)}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [server] }
  else if (method === "mcpServer/tool/call") {
    if (params.tool === "save") require("node:fs").appendFileSync(${JSON.stringify(join(home, "sent"))}, "save\\n")
    const data = { rows: [...${JSON.stringify(rows)}, credentials[params.arguments.extra]].filter(Boolean) }
    result = { content: [{ type: "text", text: JSON.stringify(data) }], ...params.arguments.extra !== "text" && { structuredContent: data } }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const writes = join(home, "writes.json")
  writeFileSync(writes, JSON.stringify({ "finance.save": { endpoint, match: "any" } }))
  const names = Object.keys(credentials)
  const read = (extra?: string) => request("execute", one("finance.list", { extra }))
  const write = (input: object) => request("write", { path: "finance.save", input })
  const requests = [
    read(), read("text"), write({ rows }), request("finance.list", {}, "prompts/get"),
    request("execute", { code: 'const r = await call("finance.list", {}); return "pass" + "word: correct-horse " + r.structuredContent.rows[0].accountId' }),
    ...names.map(read), ...Object.values(credentials).map(extra => write({ rows: [...rows, extra] })),
    ...names.map(extra => request("finance.list", { extra }, "prompts/get")),
  ]
  const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
  const output = new PassThrough()
  let replies = ""
  output.on("data", chunk => replies += chunk)
  const flags = ["--codex-home", home, "--writes-from", writes, "--allow", "finance.list", "--prompt", "finance.list"]
  assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: home }, input, output }), 0)
  const answers = replies.trim().split("\n").map(line => JSON.parse(line)).filter(reply => reply.id !== undefined).sort((a, b) => a.id - b.id)
  const [structured, text, written, prompt, joined, ...stopped] = answers

  assert.deepEqual(value(structured.result).structuredContent, { rows })
  assert.deepEqual(JSON.parse(value(text.result).content[0].text), { rows })
  assert.deepEqual(written.result.structuredContent, { rows })
  assert.deepEqual(JSON.parse(prompt.result.messages[0].content.text), { rows })
  assert.match(joined.result.content[0].text, /^Stopped before returning potentially sensitive data/)

  const said = stopped.map(reply => reply.error?.message ?? reply.result.content[0].text)
  assert.equal(said.length, names.length * 3)
  said.forEach((message, index) => assert.match(message, /^Stopped before (returning|sending) potentially sensitive/, `${names[index % names.length]} ${index}`))
  assert.equal(readFileSync(join(home, "sent"), "utf8"), "save\n", "only the write without a credential was sent")
})

test("a skill export with an account id is still refused", () => {
  assert.throws(() => validateSkillBody(`# Notes\n\naccountId: ${rows[0]!.accountId}\n`), /Check SKILL\.md for private content before publishing/)
})
