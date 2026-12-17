import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { serveGateway } from "../cli/src/gateway.mjs"
// @ts-expect-error plain JavaScript package
import { cloudflareAccess } from "../cli/src/cloudflare-access.mjs"
import { one } from "./gateway-script.ts"

test("Access uses only granted operations and keeps credentials out of gateway replies", async t => {
  const data = mkdtempSync(join(tmpdir(), "cf-access-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const account = "a".repeat(32)
  const policy = "00000000-0000-4000-8000-000000000001"
  const token = "00000000-0000-4000-8000-000000000002"
  const endpoint = "https://api.cloudflare.com/client/v4"
  const grantsFrom = join(data, "grants")
  const writes = {
    "cloudflare_access.create_token": { endpoint, match: { name: "test" }, destructive: true },
    "cloudflare_access.include_token": { endpoint, match: { policy }, destructive: true },
  }
  const reads = ["cloudflare_access.list_tokens", "cloudflare_access.get_policy"]
  writeFileSync(grantsFrom, JSON.stringify({ version: 1, reads, prompts: [], writes }), { mode: 0o600 })
  const calls: string[] = []
  const original = { decision: "non_identity", name: "CI", include: [{ service_token: { token_id: policy } }], exclude: [], require: [] }
  let saved = original
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.split("/access/")[1]!
    calls.push(init.method + " " + path)
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake-key")
    assert.equal(init.redirect, "error")
    const created = { id: token, name: "test", client_id: "example", client_secret: "never-return" }
    if (path.startsWith("service_tokens")) {
      const exists = calls.includes("POST service_tokens")
      return Response.json({ success: true, result: init.method === "POST" ? created : exists ? [created] : [] })
    }
    if (init.method === "PUT") saved = JSON.parse(String(init.body))
    return Response.json({ success: true, result: saved })
  })
  const add = { name: "write", arguments: { path: "cloudflare_access.include_token", input: { policy, serviceTokenId: token } } }
  const requests = [
    { name: "search", arguments: {} },
    { name: "execute", arguments: one(reads[0]!, {}) },
    { name: "write", arguments: { path: "cloudflare_access.create_token", input: { name: "other" } } },
    { name: "write", arguments: { path: "cloudflare_access.create_token", input: { name: "test" } } },
    { name: "write", arguments: { path: "cloudflare_access.create_token", input: { name: "test" } } },
    add, add,
    { name: "execute", arguments: one(reads[1]!, { policy: "../escape" }) },
  ]
  const input = Readable.from(requests.map((params, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n"))
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  await serveGateway({ data, home: data, input, output, grantsFrom, env: { EVERYPLACE_CF_ACCOUNT: account, EVERYPLACE_CF_ACCESS_TOKEN: "fake-key" } })
  assert.doesNotMatch(text, /never-return|fake-key/)
  const results = text.trim().split("\n").map(line => JSON.parse(line).result)
  assert.deepEqual(results.map(r => !!r.isError), [false, false, true, false, true, false, false, true], text)
  assert.equal(JSON.parse(results[0].content[0].text).length, 4)
  assert.deepEqual(saved, { ...original, include: [...original.include, { service_token: { token_id: token } }] })
  const list = "GET service_tokens?per_page=100&page=1"
  assert.deepEqual(calls, [list, list, "POST service_tokens", list, ...["GET", "PUT", "GET", "GET"].map(method => method + " policies/" + policy)])
  const file = join(data, "private", "cloudflare-access", account, token + ".json")
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).client_secret, "never-return")
})

test("creation checks later token pages without a total page count", async t => {
  const data = mkdtempSync(join(tmpdir(), "cf-access-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const access = cloudflareAccess("a".repeat(32), "fake-key", data)
  const calls: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const page = Number(new URL(url).searchParams.get("page"))
    calls.push(init.method + " " + page)
    const result = page === 1 ? [{ name: "first" }, { name: "second" }] : [{ name: "existing" }]
    return Response.json({ success: true, result, result_info: { page, per_page: 2 } })
  })
  await assert.rejects(access.invoke("create_token", { name: "existing" }), /already exists/)
  assert.deepEqual(calls, ["GET 1", "GET 2"])
})

test("an included service token cannot make a block policy a successful write", async t => {
  const access = cloudflareAccess("a".repeat(32), "fake-key", tmpdir())
  const policy = "00000000-0000-4000-8000-000000000001"
  const serviceTokenId = "00000000-0000-4000-8000-000000000002"
  const result = { decision: "block", include: [{ service_token: { token_id: serviceTokenId } }] }
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, result }))
  await assert.rejects(access.invoke("include_token", { policy, serviceTokenId }), /service authentication policy/)
})
