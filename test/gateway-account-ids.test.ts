// An account id names an account and opens nothing, so a granted tool may take and return one. Credentials still stop.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { valueContainsSecret } from "../cli/src/gateway.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { containsCredential, containsSecret, namesCredential } from "../shared/redaction.ts"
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
  // A Better Auth account row. Its compound names used to pass unless an account id sat beside them.
  session: { accountId: "104512345678901234567", providerId: "google", accessToken: "ya29.a0AfB_byC3d4E5f6", refreshToken: "1//0gAbCdEfGh-L9Ir", idToken: null },
  cookie: { headers: { "set-cookie": ["theme=dark; session=s3ss10nvalue; Path=/"] } },
  basic: { headers: { Authorization: `Basic ${btoa("ana:correct-horse")}` } },
  database: { url: "postgres://app:c0rrect-h0rse@db.example.com:5432/app" },
}
// What connected services send beside account ids, and what docs and code say about credentials without holding one.
const harmless = {
  multiline: "first\ndesign-token: color.primary.normal\naccess-token: [REDACTED]\nlast",
  maskedUrl: "https://example.com/?token=********&access_token=[REDACTED]",
  "next-page-token": "4f9a8b7c6d5e4f3a", "design-token": "color.primary.normal", token: "********", "access-token": "[REDACTED]",
  nextPageToken: "CAUQAA4f9a8b7c6d5e", next_page_token: "b2Zmc2V0OjEwMA4f9a", nextSyncToken: "CPDAlvWDx70CEPDAlvWDx70C", pageToken: "4f9a8b7c6d5e4f3a",
  "next-cursor": "4f9a8b7c6d5e4f3a", continuation_token: "4f9a8b7c6d5e4f3a", endCursor: "4f9a8b7c-6d5e-4f3a", next_token: "4f9a8b7c6d5e4f3a",
  max_tokens: 4096, tokenCount: 123456789, total_token: 123456789, input_tokens: 1234567890, accessTokenExpiresAt: "2027-01-02T10:00:00.000Z", token_type: "authorization_code",
  accessToken: null, refreshToken: "", hasPassword: true, clientSecret: false, api_token: "phc_4f9a8b7c6d5e4f3a4f9a8b7c",
  client_secret: "[REDACTED]", access_token: "********", refresh_token: "ya29...9f3a", webhookSecret: "••••••••••", idToken: "<redacted>", authToken: "${AUTH_TOKEN}",
  resetPassword: "Password reset sent", bot_token: "YOUR_BOT_TOKEN", grants: { refreshToken: "refresh_token" }, cookie: "required",
  docs: "Send access_token: required for every call. Basic authentication works too, and a client_secret: server-side only value never leaves.\nThe Cookie: header and Set-Cookie: are listed below.",
  code: "const row = { accessToken: account.accessToken, refreshToken: oauth2.refreshToken, clientSecret: process.env.CLIENT_SECRET }\nconst key = org ? \"ORG_TOKEN\" : \"SKILLS_TOKEN\"\nconst db = { authToken: definition_0.connection.authToken ?? undefined }\nconst accessToken = await getAccessToken(user1)\nidToken: text(\"id_token\"), refreshToken?: string\naccessToken: Uint8Array;",
  env: "sed s/^CLIENT_SECRET=$/CLIENT_SECRET=$(openssl rand -hex 32)/\nCLIENT_SECRET=$CLIENT_SECRET\nACCESS_TOKEN=\nREFRESH_TOKEN=<token>",
  tutorial: "# Sign in\n\nconst clientSecret = \"REPLACE_ME\"\nconst webhookSecret = \"process.env.WEBHOOK_SECRET_V2\"\nSet clientSecret: optional.",
  settings: [{ accessToken: "(redacted)" }, { designToken: "color.primary.normal" }, { designToken: "4f9a8b7c6d5e4f3a" }, { accessToken: "someLongVariableName" }, { clientSecret: "REPLACE_WITH_YOUR_SECRET_2" }],
  urls: "http://localhost:3000/@scope https://example.com:8443/a postgres://app:${DB_PASSWORD}@db postgres://app:****@db docker://node:24.1@sha256:4f9a8b7c",
}
const answered = [...rows, harmless]
const request = (name: string, args: object, method = "tools/call") => ({ method, params: { name, arguments: args } })

test("a scan window ending inside a mask does not withhold a script reply", () => {
  const content = [{ type: "text", text: JSON.stringify({ rows: answered }) }]
  for (const result of [{ content }, { content, structuredContent: { rows: answered } }])
    assert.equal(valueContainsSecret(JSON.stringify(result)), false)
})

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
    const data = { rows: [...${JSON.stringify(answered)}, credentials[params.arguments.extra]].filter(Boolean) }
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
    read(), read("text"), write({ rows: answered }), request("finance.list", {}, "prompts/get"),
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

  assert.deepEqual(value(structured.result).structuredContent, { rows: answered })
  assert.deepEqual(JSON.parse(value(text.result).content[0].text), { rows: answered })
  assert.deepEqual(written.result.structuredContent, { rows: answered })
  assert.deepEqual(JSON.parse(prompt.result.messages[0].content.text), { rows: answered })
  assert.match(joined.result.content[0].text, /^Stopped before returning potentially sensitive data/)

  const said = stopped.map(reply => reply.error?.message ?? reply.result.content[0].text)
  assert.equal(said.length, names.length * 3)
  said.forEach((message, index) => assert.match(message, /^Stopped before (returning|sending) potentially sensitive/, `${names[index % names.length]} ${index}`))
  assert.equal(readFileSync(join(home, "sent"), "utf8"), "save\n", "only the write without a credential was sent")
})

// Under a compound name only an unbroken value of 16 characters or more that looks random counts, so words and short values pass.
const LEAKS = [
  "https://example.com/?token=********&access_token=abcdef", "user-token: example-token-value", "token: 12345678", "password: correct-horse", "token: ******** token: 12345678",
  ...["access_token", "accessToken", "access-token", "refresh_token", "refreshToken", "id_token", "client_secret", "clientSecret", "x-client-secret", "db_password", "userPassword",
    "private_key", "privateKey", "secretAccessKey", "CLOUDFLARE_API_TOKEN", "stripeApiKey", "APIKey"].flatMap(name =>
    [JSON.stringify({ [name]: "4f9a8b7c6d5e4f3a" }), `${name}: 4f9a8b7c6d5e4f3a`, `${name}=4f9a8b7c6d5e4f3a`, `${name} = '4f9a8b7c6d5e4f3a'`]),
  '{"accessToken":"AbCxYzQrTuVwKmNp"}', '{"dbPassword":"{x9Kd82kdq-7Lw2pQ"}', '{"dbPassword":"$ecret-pa55-w0rd-9"}', "PGPASSWORD=c0rrect-h0rse-battery PORT=5432",
  "ACCESS_TOKEN=\nREFRESH_TOKEN=4f9a8b7c6d5e4f3a", "accessToken: refreshToken=4f9a8b7c6d5e4f3a", 'accessToken: "$2b$10$abcdefghijkl"', "access_token=4f9a8b7c6d5e4f3a&scope=read",
  "accessToken: ya29.a0AfB_byC3d4E5f6g7", "Cookie: session=4f9a8b7c6d5e", "set-cookie: theme=dark; sid=4f9a8b7c6d5e; Path=/", '{"cookie":"sid=4f9a8b7c6d5e"}',
  `Authorization: Basic ${btoa("ana:hunter2")}`, `basic ${btoa("a-long-user-name@example.com:" + "p".repeat(200))}`,
  "postgres://user:pass@host", "redis://:4f9a8b7c@cache:6379", "https://ana:correct-horse@example.com/a",
]

test("a credential under a compound name, a cookie, basic auth or a URL password is found however it is nested", () => {
  const rules = { containsCredential, containsSecret }
  for (const [rule, holds] of Object.entries(rules)) for (const leak of LEAKS) {
    for (const before of ["", "line one\n", "x ".repeat(3000) + "\n"]) for (const after of ["", "\nlast \"line\"", "\n" + "y ".repeat(3000)]) {
      const plain = before + leak + after
      const once = JSON.stringify({ text: plain })
      for (const text of [plain, once, JSON.stringify({ text: once })]) assert.equal(holds(text), true, `${rule} ${leak} ${text.length}`)
    }
  }
  for (const [key, item] of Object.entries(harmless)) {
    const once = JSON.stringify({ [key]: item })
    for (const text of [once, JSON.stringify({ text: once }), JSON.stringify({ text: JSON.stringify({ text: once }) }), typeof item === "string" ? `first\n${key}: ${item}\nlast` : once])
      assert.equal(containsCredential(text), false, text)
  }
  for (const name of ["accessToken", "refresh_token", "CLIENT-SECRET", "X-Api-Key", "PGPASSWORD"]) assert.equal(namesCredential(name), true, name)
  for (const name of ["nextPageToken", "designToken", "tokenCount", "accountId", "amount"]) assert.equal(namesCredential(name), false, name)
})

test("long texts without a credential are read in linear time", () => {
  for (const text of ["a-".repeat(500_000), "access_token ".repeat(80_000), "cookie: a; ".repeat(90_000), "://a:".repeat(200_000), "token: ".repeat(140_000), "basic ".repeat(160_000)]) {
    for (const sample of [text, JSON.stringify("\n" + text)]) {
      const start = performance.now()
      assert.equal(containsCredential(sample), false, sample.slice(0, 20))
      assert.ok(performance.now() - start < 2_000, sample.slice(0, 20))
    }
  }
})

test("a skill export with an account id is still refused", () => {
  assert.throws(() => validateSkillBody(`# Notes\n\naccountId: ${rows[0]!.accountId}\n`), /Check SKILL\.md for private content before publishing/)
})
