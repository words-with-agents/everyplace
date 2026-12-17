import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_ORIGIN } from "../cli/src/drop-feed.mjs"
import { parseDropOrigin as machineParse } from "../cli/src/drop-oauth.mjs"
import { DEFAULT_DROP_ORIGIN, DROP_CONNECT_PATH, parseDropOrigin, readReturn, safeAuthorizeUrl } from "../app/utils/drop-connect.ts"

Object.assign(globalThis, { defineNuxtConfig: (config: unknown) => config })
const { default: config } = await import("../nuxt.config.ts") as { default: { routeRules: Record<string, { headers?: Record<string, string> }> } }

test("the page and the machine accept the same Drop addresses", () => {
  assert.equal(DEFAULT_DROP_ORIGIN, DEFAULT_ORIGIN)
  const good = ["https://drop.vitehub.dev", "https://drop.example/", "http://localhost:3000", "http://127.0.0.1:4000/"]
  const bad = ["http://drop.example", "https://drop.example/agents", "https://drop.example/?a=1", "https://drop.example#x", "https://me:pw@drop.example", "javascript:alert(1)", "//drop.example", "drop.example", "", null, 4]
  for (const value of good) assert.equal(parseDropOrigin(value), machineParse(value), String(value))
  assert.equal(parseDropOrigin("https://drop.example/"), "https://drop.example")
  for (const value of bad) {
    assert.equal(parseDropOrigin(value), null, String(value))
    assert.throws(() => machineParse(value), Error, String(value))
  }
})

test("the page only goes to the Drop it showed, for that Drop's agent feed and nothing more", () => {
  const origin = "https://drop.example"
  const ask = (...resources: string[]) => `?${new URLSearchParams([["state", "1"], ...resources.map(value => ["resource", value])])}`
  const feed = `${origin}/api/agent/feed`
  assert.equal(safeAuthorizeUrl(`${origin}/authorize${ask(feed)}`, origin), `${origin}/authorize${ask(feed)}`)
  assert.ok(safeAuthorizeUrl(`http://127.0.0.1:3000/authorize${ask("http://127.0.0.1:3000/api/agent/feed")}`, "http://127.0.0.1:3000"))
  for (const value of [`https://other.example/authorize${ask(feed)}`, `http://drop.example/authorize${ask(feed)}`, `${origin}/authorize${ask(`${origin}/mcp`)}`, `${origin}/authorize${ask(feed, `${origin}/mcp`)}`, `${origin}/authorize${ask()}`, "javascript:alert(1)", "/authorize", "", undefined, 1])
    assert.equal(safeAuthorizeUrl(value, origin), null, String(value))
})

test("a return from Drop is a code, a refusal or nothing", () => {
  assert.deepEqual(readReturn("?code=c1&state=s1&iss=https%3A%2F%2Fdrop.example"), { kind: "code", state: "s1", code: "c1", iss: "https://drop.example" })
  assert.deepEqual(readReturn("?error=access_denied&state=s1"), { kind: "denied", state: "s1" })
  assert.deepEqual(readReturn("?origin=https%3A%2F%2Fdrop.example"), { kind: "none" })
  assert.deepEqual(readReturn("?code=c1"), { kind: "none" }, "a code with no state is never used")
})

test("the connect page sends no referrer and cannot be framed", () => {
  const headers = config.routeRules[DROP_CONNECT_PATH]?.headers
  assert.equal(headers?.["referrer-policy"], "no-referrer")
  assert.equal(headers?.["x-frame-options"], "DENY")
  assert.equal(headers?.["content-security-policy"], "frame-ancestors 'none'")
  assert.equal(headers?.["cache-control"], "private, no-store")
})
