import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { H3, HTTPError } from "h3"
import { routeRules, type RouteRulesConfig } from "h3/rules"

Object.assign(globalThis, { defineNuxtConfig: (config: unknown) => config })
const { default: config } = await import("../nuxt.config.ts") as unknown as { default: { routeRules: RouteRulesConfig } }

const root = new URL("../server/api/", import.meta.url)
const NO_STORE = "private, no-store"
const REVALIDATE = "private, no-cache"
const IMMUTABLE = "private, max-age=31536000, immutable"

/** What a client receives after the route rules run, which is after the handler: Nitro compiles this same h3 code into the server. */
async function served(path: string, method: string, own?: string, status = 200) {
  const app = new H3().use(routeRules(config.routeRules)).all("/**", event => {
    if (own) event.res.headers.set("cache-control", own)
    if (status >= 400) throw new HTTPError({ status })
    return status === 304 ? new Response(null, { status, headers: { etag: '"a"', "cache-control": own! } }) : "ok"
  })
  const response = await app.request(path, { method })
  assert.equal(response.status, status)
  return response.headers.get("cache-control")
}

const handlers = globSync("**/*.ts", { cwd: root }).map(file => {
  const [, route, method = "get"] = /^(.*?)(?:\.(get|post|patch|put|delete))?\.ts$/.exec(file)!
  const path = `/api/${route!.replace(/(^|\/)index$/, "")}`.replace(/\/$/, "").replace(/\[(?:\.{3})?(\w+)\]/g, "x")
  return { file, path, method: method.toUpperCase(), source: readFileSync(new URL(file, root), "utf8") }
})

test("every API read that answers with an ETag to revalidate keeps its cache header behind the /api/** rule", async () => {
  // The CLI reads this one with a bearer token and keeps no HTTP cache, so it stays out of every store.
  const unstored = "device/limitations.get.ts"
  const revalidated = handlers.filter(({ file, source }) => /_CACHE_CONTROL\b/.test(source) && file !== unstored)
  assert.deepEqual(revalidated.map(({ path }) => path).sort(), ["history", "limitations", "tasks", "teleproxy", "usage", "webhooks"].map(name => `/api/workspaces/x/${name}`))
  for (const { path, method } of revalidated) {
    assert.equal(await served(path, method, REVALIDATE), REVALIDATE, path)
    assert.equal(await served(path, method, REVALIDATE, 304), REVALIDATE, `${path} 304`)
  }
})

test("profile logos and computer icons keep the lifetime their handler chose", async () => {
  const images = handlers.filter(({ source }) => /get(?:WorkspaceLogo|MachineIcon)Response/.test(source))
  assert.deepEqual(images.map(({ path }) => path).sort(), ["/api/workspaces/x/logo", "/api/workspaces/x/machines/x/icon"])
  for (const { path } of images) {
    for (const own of [IMMUTABLE, REVALIDATE]) assert.equal(await served(path, "GET", own), own, path)
  }
})

test("every other API reply stays out of the browser's cache, errors and new webhook secrets included", async () => {
  const exempt = /^\/api\/workspaces\/x\/(?:(?:usage|history|tasks|limitations|webhooks|teleproxy|logo)|machines\/x\/icon)$/
  const others = handlers.filter(({ path, method }) => method !== "GET" || !exempt.test(path))
  for (const path of ["/api/session", "/api/workspaces", "/api/workspaces/x", "/api/workspaces/x/claude-fallback"]) assert.ok(others.some(handler => handler.path === path && handler.method === "GET"), path)
  assert.ok(others.some(({ path, method }) => path === "/api/workspaces/x/webhooks" && method === "POST"))
  for (const { path, method } of others) {
    assert.equal(await served(path, method), NO_STORE, `${method} ${path}`)
    assert.equal(await served(path, method, undefined, 404), NO_STORE, `${method} ${path} 404`)
  }
})
