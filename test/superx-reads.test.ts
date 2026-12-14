import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { postId, run, SUPERX_MCP } from "../plugins/everyplace/skills/superx-reads/superx-reads.mjs"

const skill = readFileSync("plugins/everyplace/skills/superx-reads/SKILL.md", "utf8")
const KEY = "sxk_SyntheticKey123"
const profile = join(tmpdir(), "superx-profile")
const env = { CODEX_HOME: profile, SUPERX_API_KEY: KEY }
const id = "1938765432109876543"

// Synthetic registration in the shape `codex mcp list --json` prints (Codex 0.177.4).
const transport = {
  type: "streamable_http", url: SUPERX_MCP, bearer_token_env_var: "SUPERX_API_KEY", http_headers: null,
  env_http_headers: null, http_headers_helper_env_vars: [], http_headers_helper: null,
}
const registration = { name: "superx_local", enabled: true, transport, auth_status: "bearer_token" }

// Synthetic tools in the shape SuperX documents at docs.superx.so/mcp-server, plus write tools the script must never call.
const tools = [
  { name: "get_me", inputSchema: { type: "object", properties: {} } },
  { name: "lookup_x_post", inputSchema: { type: "object", properties: { post_id: { type: "string" }, include_quotes: { type: "boolean" } }, required: ["post_id"] } },
  { name: "schedule_post", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "predict_viral_score", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
]
// From the documented GET /v1/x/posts/{id} and GET /v1/me examples.
const post = {
  id, url: `https://x.com/buildersam/status/${id}`, text: "I built my first product in 30 days with zero audience.",
  created_at: "2026-06-20T15:04:00.000Z", in_reply_to_id: null,
  author: { x_user_id: "44196397", username: "buildersam", name: "Sam Fields", avatar_url: "https://pbs.twimg.com/a.jpg", verified: null, followers_count: 8421 },
  metrics: { likes: 4211, replies: 312, reposts: 388, quotes: 44, views: 512000, bookmarks: 1904 },
  media: [{ type: "photo", url: "https://pbs.twimg.com/m.jpg", video_url: null, width: 1, height: 1 }],
}
const me = {
  owner: { id: "1178367350552305665", name: "Jordan Rivers", email: "jordan@example.com" },
  plan: { tier: 2, label: "Pro", is_trial: false },
  key: { id: 3, name: "My script", key_prefix: "sxk_Ab3dEf9h", scopes: ["read"] },
  credits: { remaining: 712, pool: 750 },
}
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const toolError = (code: string) => ({ isError: true, content: [{ type: "text", text: `${code}: denied` }] })

type Reply = Response | ((body: any) => Response)
type Request = { url: string, init: RequestInit, body: any }
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } })
const rpc = (result: unknown) => (body: any) => json({ jsonrpc: "2.0", id: body.id, result })
const sse = (result: unknown) => (body: any) => new Response(
  `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`,
  { headers: { "content-type": "text/event-stream", "mcp-session-id": "session-1" } },
)
const handshake: Reply[] = [rpc({ protocolVersion: "2025-06-18", capabilities: { tools: {} } }), new Response(null, { status: 202 }), rpc({ tools })]

async function superx(args: string[], fixture: { registrations?: unknown, env?: Record<string, string>, replies?: Reply[] } = {}) {
  const requests: Request[] = []
  const output: string[] = []
  const replies = [...(fixture.replies ?? [...handshake, rpc(text({ data: me }))])]
  const status = await run(args, {
    env: fixture.env ?? env,
    list: async (listEnv: unknown) => {
      assert.equal(listEnv, fixture.env ?? env)
      return "registrations" in fixture ? fixture.registrations : [registration]
    },
    fetch: async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push({ url, init, body })
      const reply = replies.shift()
      assert.ok(reply, `unexpected ${body.method}`)
      return typeof reply === "function" ? reply(body) : reply
    },
    log: (line: string) => output.push(line),
  })
  assert.equal(output.length, 1)
  assert.doesNotMatch(output[0]!, /sxk_/)
  assert.doesNotMatch(output[0]!, /jordan@example\.com|Jordan Rivers/)
  return { status, out: JSON.parse(output[0]!), requests, calls: requests.map(({ body }) => body.method === "tools/call" ? body.params.name : body.method) }
}

test("the skill documents only the check and one post lookup, through the exact endpoint", () => {
  const commands = [...skill.matchAll(/^CODEX_HOME=.* node <this skill's folder>\/superx-reads\.mjs (.+)$/gm)].map(match => match[1])
  assert.deepEqual(commands, ["check --server superx_local", "lookup https://x.com/<user>/status/<id> --server superx_local"])
  assert.match(skill, /does not give an agent MCP access/)
  assert.match(skill, /calls only `get_me` and `lookup_x_post`/)
  assert.ok(skill.includes(SUPERX_MCP))
  assert.doesNotMatch(skill, /sxk_\w|\/v1\/mcp\/[^<\s`]/)
})

test("check proves the profile's key reaches SuperX directly and prints only scopes and plan", async () => {
  const result = await superx(["check"])
  assert.equal(result.status, 0)
  assert.deepEqual(result.calls, ["initialize", "notifications/initialized", "tools/list", "get_me"])
  for (const { url, init } of result.requests) {
    assert.equal(url, SUPERX_MCP)
    assert.equal(init.redirect, "error")
    assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${KEY}`)
  }
  assert.deepEqual(result.out, { ok: true, server: "superx_local", endpoint: SUPERX_MCP, key: { plan: "Pro", scopes: ["read"], readOnly: true } })
  const write = await superx(["check"], { replies: [...handshake, rpc(text({ data: { ...me, key: { ...me.key, scopes: ["read", "write"] } } }))] })
  assert.equal(write.out.key.readOnly, false)
})

test("an SSE reply is used without waiting for the server to close the stream", async () => {
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const initialize: Reply = body => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const chunk of [
          ': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","id":99,"result":{}}\r\n\r\n',
          `data: {"jsonrpc":"2.0","id":${body.id},"method":"ping"}\r\n\r\n`,
          `event: message\r\ndata: {"jsonrpc":"2.0","id":${body.id},\r`,
          '\ndata: "result":{"protocolVersion":"2025-06-18"}}\r\n\r',
          '\n',
        ]) controller.enqueue(encoder.encode(chunk))
        timer = setTimeout(() => controller.error(new Error("server kept the stream open")), 250)
      },
      cancel() {
        cancelled = true
        clearTimeout(timer)
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "mcp-session-id": "open-stream" } })
  }
  const result = await superx(["check"], { replies: [initialize, ...handshake.slice(1), rpc(text({ data: me }))] })
  assert.equal(result.status, 0, result.out.reason)
  assert.equal(cancelled, true)
  assert.equal((result.requests[1]!.init.headers as Record<string, string>)["mcp-session-id"], "open-stream")
})

test("lookup reads one post with post_id only and keeps a fixed set of public fields", async () => {
  const result = await superx(["lookup", `https://x.com/buildersam/status/${id}?s=20`], {
    replies: [sse({ protocolVersion: "2025-06-18" }), new Response(null, { status: 202 }), sse({ tools }), sse(text({ data: { post: { ...post, text: `leak ${KEY}` } } }))],
  })
  assert.equal(result.status, 0)
  assert.deepEqual(result.calls, ["initialize", "notifications/initialized", "tools/list", "lookup_x_post"])
  assert.deepEqual(result.requests.at(-1)!.body.params, { name: "lookup_x_post", arguments: { post_id: id } })
  const headers = result.requests.at(-1)!.init.headers as Record<string, string>
  assert.equal(headers["mcp-session-id"], "session-1")
  assert.equal(headers["mcp-protocol-version"], "2025-06-18")
  assert.deepEqual(result.out.post, {
    id, url: post.url, text: "leak [redacted]", created_at: post.created_at, in_reply_to_id: null,
    author: { username: "buildersam", name: "Sam Fields" }, metrics: post.metrics,
    media: [{ type: "photo", url: "https://pbs.twimg.com/m.jpg" }], card: null, quoted_post: null,
  })
})

test("a website session without an API key is refused before any request, and a 401 stops at the handshake", async () => {
  for (const missing of [{ CODEX_HOME: profile }, { ...env, SUPERX_API_KEY: "session-cookie" }]) {
    const result = await superx(["check"], { env: missing })
    assert.equal(result.status, 1)
    assert.match(result.out.reason, /SUPERX_API_KEY does not hold a SuperX API key/)
    assert.deepEqual(result.requests, [])
  }
  const denied = await superx(["lookup", id], { replies: [json({ error: { code: "invalid_api_key", message: `Unknown key ${KEY}` } }, 401)] })
  assert.equal(denied.status, 1)
  assert.deepEqual(denied.calls, ["initialize"])
  assert.match(denied.out.reason, /401 invalid_api_key.*signed in on superx\.so does not grant MCP access.*SUPERX_API_KEY/)
  const toolDenied = await superx(["check"], { replies: [...handshake, rpc(toolError("invalid_api_key"))] })
  assert.match(toolDenied.out.reason, /401 invalid_api_key/)
})

test("the registration must be the one exact endpoint with the key in an environment variable", async () => {
  const keyed = { ...registration, name: "superx_web", enabled: false, transport: { ...transport, url: `${SUPERX_MCP}/${KEY}`, bearer_token_env_var: null } }
  const inline = { ...registration, name: "superx_header", transport: { ...transport, bearer_token_env_var: null, http_headers: { Authorization: `Bearer ${KEY}` } } }
  const cases: [unknown, RegExp][] = [
    [[], /no SuperX registration named `superx_local`/],
    [[registration, registration], /no SuperX registration named/],
    [[{ ...registration, name: "superx" }], /no SuperX registration named `superx_local`/],
    [[registration, keyed], /`superx_web` keeps the key in the profile's config/],
    [[registration, inline], /`superx_header` keeps the key/],
    [[{ ...registration, transport: { ...transport, url: "https://API.superx.so./v1/mcp?key=x" } }], /keeps the key/],
    [[{ ...registration, transport: { ...transport, url: "https://superx.example/v1/mcp" } }], /no SuperX registration named/],
    [[{ ...registration, enabled: false }], /not an enabled/],
    [[{ ...registration, transport: { ...transport, type: "stdio" } }], /not an enabled/],
    [[{ ...registration, transport: { ...transport, bearer_token_env_var: null } }], /bearer_token_env_var/],
    [null, /Could not read/],
  ]
  for (const [registrations, reason] of cases) {
    const result = await superx(["check"], { registrations })
    assert.equal(result.status, 1, JSON.stringify(registrations))
    assert.match(result.out.reason, reason)
    assert.deepEqual(result.requests, [])
  }
  const relative = await superx(["check"], { env: { ...env, CODEX_HOME: "profiles/superx" } })
  assert.match(relative.out.reason, /absolute path/)
  const other = await superx(["check", "--server", "superx_work"], {
    registrations: [registration, { ...registration, name: "superx_work", transport: { ...transport, bearer_token_env_var: "SUPERX_WORK_KEY" } }],
    env: { ...env, SUPERX_WORK_KEY: "sxk_WorkKey" },
  })
  assert.equal(other.status, 0)
  assert.equal((other.requests[0]!.init.headers as Record<string, string>).authorization, "Bearer sxk_WorkKey")
})

test("contract drift stops before any tool call", async () => {
  const lookup = tools[1]!
  for (const drift of [
    tools.filter(tool => tool.name !== "get_me"),
    tools.filter(tool => tool !== lookup),
    [tools[0], { ...lookup, inputSchema: { ...lookup.inputSchema, properties: { ...lookup.inputSchema.properties, account: { type: "string" } } } }],
    [tools[0], { ...lookup, inputSchema: { ...lookup.inputSchema, properties: { post_id: { type: "number" }, include_quotes: { type: "boolean" } } } }],
    [tools[0], { ...lookup, inputSchema: { ...lookup.inputSchema, required: [] } }],
    [tools[0], { ...lookup, inputSchema: { ...lookup.inputSchema, required: ["post_id", "include_quotes"] } }],
    [tools[0], { ...lookup, inputSchema: { ...lookup.inputSchema, required: "post_id" } }],
    [tools[0], { ...lookup, annotations: { destructiveHint: true } }],
  ]) {
    const result = await superx(["lookup", id], { replies: [handshake[0]!, handshake[1]!, rpc({ tools: drift })] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.calls, ["initialize", "notifications/initialized", "tools/list"])
  }
})

test("lookup refuses another post, retries post_not_found once and stops on quota or subscription errors", async () => {
  for (const wrong of [{ ...post, id: "1" }, { ...post, url: "https://evil.example/status/" + id }, { ...post, text: undefined }, null]) {
    const result = await superx(["lookup", id], { replies: [...handshake, rpc(text({ data: { post: wrong } }))] })
    assert.equal(result.status, 1)
    assert.match(result.out.reason, /did not return the requested post/)
  }
  const gone = await superx(["lookup", id], { replies: [...handshake, rpc(toolError("post_not_found")), rpc(toolError("post_not_found"))] })
  assert.deepEqual(gone.calls.slice(3), ["lookup_x_post", "lookup_x_post"])
  assert.match(gone.out.reason, /deleted, protected or the id is wrong/)
  const flaky = await superx(["lookup", id], { replies: [...handshake, rpc(toolError("post_not_found")), rpc({ structuredContent: { data: { post } } })] })
  assert.equal(flaky.status, 0)
  assert.equal(flaky.out.post.id, id)
  const quota = await superx(["lookup", id], { replies: [...handshake, rpc(toolError("lookup_quota_exceeded"))] })
  assert.deepEqual(quota.calls.slice(3), ["lookup_x_post"])
  assert.match(quota.out.reason, /daily live lookup allowance/)
  const lapsed = await superx(["check"], { replies: [json({ error: "subscription_required: The SuperX API requires an active subscription" }, 403)] })
  assert.match(lapsed.out.reason, /subscription is not active/)
  const offline = await superx(["check"], { replies: [() => { throw new TypeError(`fetch failed for ${KEY}`) }] })
  assert.match(offline.out.reason, /Could not reach SuperX MCP \(TypeError\)/)
})

test("only one public post id or status URL is accepted", async () => {
  assert.equal(postId(id), id)
  for (const url of [`https://x.com/a_b/status/${id}`, `https://twitter.com/user/status/${id}/`, `https://mobile.x.com/i/web/status/${id}`]) assert.equal(postId(url), id)
  for (const input of ["", "abc", "1".repeat(26), `http://x.com/u/status/${id}`, `https://x.com.evil/u/status/${id}`, `https://x.com/u/status/${id}/photo/1`, `https://x.com/u/likes`, `${id},1`]) {
    assert.equal(postId(input), "", input)
  }
  for (const args of [["lookup"], ["lookup", id, "2"], ["drafts"], ["check", id], ["check", "--server"]]) {
    assert.equal((await superx(args)).status, 2, args.join(" "))
  }
  const bad = await superx(["lookup", "https://x.com/u/likes"])
  assert.equal(bad.status, 1)
  assert.deepEqual(bad.requests, [])
})

test("the script reads registrations from the selected profile through the Codex CLI", async context => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-superx-"))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const inline = { ...registration, name: "superx_header", transport: { ...transport, http_headers: { Authorization: `Bearer ${KEY}` } } }
  writeFileSync(join(root, "codex"), `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "mcp list --json" || process.env.CODEX_HOME !== ${JSON.stringify(root)}) process.exit(3)
require("node:fs").writeFileSync(1, ${JSON.stringify(JSON.stringify([registration, inline]))})
`, { mode: 0o700 })
  const output: string[] = []
  const status = await run(["check"], {
    env: { PATH: root, CODEX_HOME: root, SUPERX_API_KEY: KEY },
    fetch: async () => assert.fail("no request after a keyed registration"),
    log: (line: string) => output.push(line),
  })
  assert.equal(status, 1)
  assert.match(output[0]!, /`superx_header` keeps the key/)
  assert.doesNotMatch(output[0]!, /sxk_/)
})
