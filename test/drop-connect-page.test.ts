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

test("the page only goes to an https address, or one on this computer", () => {
  assert.equal(safeAuthorizeUrl("https://drop.example/authorize?state=1"), "https://drop.example/authorize?state=1")
  assert.ok(safeAuthorizeUrl("http://127.0.0.1:3000/authorize"))
  for (const value of ["http://drop.example/authorize", "javascript:alert(1)", "data:text/html,x", "https://u:p@drop.example/a", "/authorize", "", undefined, 1])
    assert.equal(safeAuthorizeUrl(value), null, String(value))
})

test("a return from Drop is a code, a refusal or nothing", () => {
  assert.deepEqual(readReturn("?code=c1&state=s1"), { kind: "code", state: "s1", code: "c1" })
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
