import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { connectDatabase } from "@vite-hub/comments/runtime/connect/node"
import { defineComments } from "vite-hub/comments"
import { defineCommentsPlugin, viteHubPageSessionHandler } from "vite-hub/comments/runtime"
import { compactPublicAssets, nitroCompactPublicAssetsPlugin, type PublicAsset } from "../scripts/nitro-compact-public-assets.ts"
import { deferCommentsPlugin } from "../scripts/vitehub-comments-deferred.ts"
import { comments } from "../server/comments.ts"

const USER_DATA = Symbol.for("vitehub.user-data")
const shared = globalThis as unknown as Record<symbol, any>

type App = { h3: { fetch: (request: Request) => Promise<Response> }; hooks: { hook: () => void } }

const PAGE = "<!doctype html><html><head><title>x</title></head><body><p>hello</p></body></html>"
async function route(request: Request) {
  const { pathname } = new URL(request.url)
  const html = { "content-type": "text/html;charset=utf-8", etag: '"page"' }
  if (pathname === "/_vitehub/page/tools") return viteHubPageSessionHandler.fetch(request)
  if (pathname === "/data.json") return Response.json({ ok: true })
  if (pathname === "/missing") return new Response(PAGE, { status: 404, headers: html })
  if (pathname === "/api/html") return new Response(PAGE, { headers: html })
  if (pathname.startsWith("/api/")) return Response.json({ ok: true })
  if (request.headers.get("if-none-match") === '"page"') return new Response(null, { status: 304, headers: { etag: '"page"' } })
  return new Response(PAGE, { headers: html })
}

function realPlugin(databaseCalls: string[] = []) {
  return defineCommentsPlugin({
    comments,
    database: async () => { databaseCalls.push("database"); return undefined },
    overlay: "/_vitehub/comments/assets/overlay.js?v=4",
    base: "",
    development: false,
    session: async event => event.headers?.get("cookie")?.includes("member") ? { id: "u1", name: "Ada" } : null,
  } as Parameters<typeof defineCommentsPlugin>[0]) as (app: unknown) => void
}

function createApp() {
  const calls: Request[] = []
  const app: App = {
    h3: { fetch: async (request) => { calls.push(request); return route(request) } },
    hooks: { hook() {} },
  }
  return { app, calls }
}

function deferred(options: { plugin?: (app: unknown) => void; failures?: number; delay?: number } = {}) {
  const { app, calls } = createApp()
  const databaseCalls: string[] = []
  const state = { loads: 0, installs: 0 }
  const plugin = options.plugin ?? realPlugin(databaseCalls)
  deferCommentsPlugin(async () => {
    state.loads++
    if (options.delay) await new Promise(resolve => setTimeout(resolve, options.delay))
    if (state.loads <= (options.failures ?? 0)) throw new Error("chunk failed")
    return { default: (nitroApp) => { state.installs++; plugin(nitroApp) } }
  })(app as never)
  return { app, calls, state, databaseCalls }
}

const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`http://localhost${path}`, { headers, method })

test("the comments plugin stays out of API, device, asset and other requests without a page", async () => {
  const { app, calls, state } = deferred()
  const requests = [
    get("/api"), get("/api/device/sync", {}, "POST"), get("/api/html", { accept: "text/html" }),
    get("/data.json"), get("/data.json", { accept: "application/json", cookie: "vitehub-tools=1" }), get("/missing"),
  ]
  for (const request of requests) await app.h3.fetch(request)
  assert.deepEqual(state, { loads: 0, installs: 0 })
  assert.deepEqual(calls, requests)
})

test("every Console, comments, session and page request loads the comments plugin once", async () => {
  for (const request of [
    get("/_vitehub"), get("/_vitehub/comments/threads"), get("/_vitehub/page/tools"), get("/_vitehub/rpc/comments.list", {}, "POST"),
    get("/_vitehub/site"), get("/"), get("/", { accept: "text/html" }), get("/apiary"), get("/", {}, "HEAD"),
  ]) {
    const { app, calls, state } = deferred()
    await app.h3.fetch(request.clone())
    await app.h3.fetch(request.clone())
    assert.deepEqual(state, { loads: 1, installs: 1 }, `${request.method} ${request.url}`)
    assert.equal(calls.length, 2, "each request renders once")
  }
})

test("concurrent first requests share one load", async () => {
  const { app, calls, state } = deferred({ delay: 10 })
  const responses = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    app.h3.fetch(get(i % 2 ? "/" : "/_vitehub/page/tools", i % 4 === 1 ? { accept: "text/html" } : {}))))
  assert.deepEqual(state, { loads: 1, installs: 1 })
  assert.equal(calls.length, 8)
  assert.deepEqual(new Set(responses.map(response => response.status)), new Set([200]))
})

test("a failed load rejects that request, and the next one loads again", async () => {
  const { app, state } = deferred({ failures: 1 })
  await assert.rejects(app.h3.fetch(get("/_vitehub")), /chunk failed/)
  assert.equal((await app.h3.fetch(get("/api/x"))).status, 200)
  assert.match(await (await app.h3.fetch(get("/"))).text(), /data-vitehub-page-tools/)
  assert.deepEqual(state, { loads: 2, installs: 1 })
})

test("a plugin that throws leaves the app as it was, and the next request installs it", async () => {
  let throws = true
  const real = realPlugin()
  const { app, state } = deferred({ plugin: (nitroApp) => { if (throws) throw new Error("install failed"); real(nitroApp) } })
  const before = app.h3.fetch
  await assert.rejects(app.h3.fetch(get("/")), /install failed/)
  assert.equal(app.h3.fetch, before)
  throws = false
  assert.match(await (await app.h3.fetch(get("/"))).text(), /data-vitehub-page-tools/)
  assert.deepEqual(state, { loads: 2, installs: 2 })
})

test("a wrapper that a later plugin added stays outside the comments plugin", async () => {
  const { app } = deferred()
  const inner = app.h3.fetch
  const seen: string[] = []
  app.h3.fetch = async (request) => {
    const response = await Reflect.apply(inner, app.h3, [request])
    seen.push((await response.clone().text()).includes("data-vitehub-page-tools") ? "with tools" : "without tools")
    return response
  }
  await app.h3.fetch(get("/"))
  await app.h3.fetch(get("/"))
  assert.deepEqual(seen, ["with tools", "with tools"])
})

test("deferred and eager comments answer every kind of request the same, first and later", async (t) => {
  t.mock.method(console, "warn", () => {})
  t.mock.method(console, "error", () => {})
  const answer = async (fetch: App["h3"]["fetch"], request: Request) => {
    const response = await fetch(request)
    return { status: response.status, headers: [...response.headers], body: await response.text() }
  }
  let compared = 0
  for (const path of ["/", "/?vitehub", "/?comment=3", "/api/html", "/apiary", "/data.json", "/missing", "/_vitehub/page/tools", "/_vitehub/page/tools?page=/"]) {
    for (const accept of ["", "text/html,*/*;q=0.8", "*/*"]) {
      for (const cookie of ["", "vitehub-tools=1", "vitehub_session=1", "vitehub-tools=0; vitehub_session=1; member"]) {
        for (const condition of ["", '"page"']) {
          for (const method of ["GET", "HEAD"]) {
            const headers = { ...accept && { accept }, ...cookie && { cookie }, ...condition && { "if-none-match": condition } }
            const eager = createApp()
            realPlugin()(eager.app)
            const lazy = deferred()
            const expected = await answer(eager.app.h3.fetch, get(path, headers, method))
            const label = `${method} ${path} ${JSON.stringify(headers)}`
            assert.deepEqual(await answer(lazy.app.h3.fetch, get(path, headers, method)), expected, `first ${label}`)
            assert.deepEqual(await answer(lazy.app.h3.fetch, get(path, headers, method)), expected, `later ${label}`)
            compared++
          }
        }
      }
    }
  }
  assert.equal(compared, 9 * 3 * 4 * 2 * 2)
})

test("the first comment from a server route loads the plugin, and is saved", async () => {
  // A definition of its own: the tests above already connected the app's.
  const own = defineComments({ authorize: context => context.console === true })
  const database = await connectDatabase(":memory:", { name: "comments" })
  const { app, state } = deferred({
    plugin: defineCommentsPlugin({ comments: own, database: () => database, schema: "comments", overlay: "/overlay.js", base: "" } as never) as never,
  })
  const [error, thread] = await own.create({ page: "/", body: "Hello", author: { id: "u1", name: "Ada" } })
  assert.equal(error, undefined)
  assert.equal(thread!.messages[0]!.body, "Hello")
  assert.deepEqual(state, { loads: 1, installs: 1 })

  // The account deletion hook of the same app removes it.
  await shared[USER_DATA].get(app).get("comments").delete("u1")
  const [, left] = await own.list({ scope: "site" })
  assert.equal(left!.flatMap(item => item.messages).some(message => message.body === "Hello"), false)
  assert.deepEqual(state, { loads: 1, installs: 1 })
})

test("deleting an account loads the plugin and deletes the person's comments", async () => {
  const { app, state, databaseCalls } = deferred()
  const owners = shared[USER_DATA].get(app)
  const stub = owners.get("comments")
  await stub.delete("u1")
  assert.deepEqual(state, { loads: 1, installs: 1 })
  assert.deepEqual(databaseCalls, ["database"])

  const real = owners.get("comments")
  assert.notEqual(real, stub)
  assert.deepEqual([stub.owner, stub.tables], [real.owner, real.tables])
})

test("an account deletion fails while the comments plugin cannot load", async () => {
  const { app } = deferred({ failures: 1 })
  await assert.rejects(shared[USER_DATA].get(app).get("comments").delete("u1"), /chunk failed/)
})

test("nuxt.config.ts swaps the plugin that vite-hub generates, and only that one", async () => {
  const generated = fileURLToPath(new URL("../.vitehub/nitro/comments/plugin.mjs", import.meta.url))
  assert.ok(existsSync(generated), "run nuxt prepare")
  assert.match(readFileSync(generated, "utf8"), /export default defineCommentsPlugin\(/)

  Object.assign(globalThis, { defineNuxtConfig: (config: unknown) => config })
  const { default: config } = await import("../nuxt.config.ts") as unknown as {
    default: { hooks: { "nitro:init": (nitro: { options: { plugins: string[] } }) => void } }
  }
  const nitro = { options: { plugins: ["/app/server/plugins/first.ts", generated, "/app/server/plugins/last.ts"] } }
  config.hooks["nitro:init"](nitro)
  const deferred = fileURLToPath(new URL("../scripts/vitehub-comments-deferred.ts", import.meta.url))
  assert.deepEqual(nitro.options.plugins, ["/app/server/plugins/first.ts", deferred, "/app/server/plugins/last.ts"])
})

const DATA_ID = "#nitro/virtual/public-assets-data"
const render = (assets: Record<string, PublicAsset>) => `export default ${JSON.stringify(assets, null, 2)};`
async function evaluate(code: string): Promise<Record<string, PublicAsset>> {
  return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default
}
function asset(name: string, index: number, encoding?: string): PublicAsset {
  const size = index * 137
  return {
    type: name.endsWith(".js") ? "text/javascript; charset=utf-8" : "image/svg+xml",
    ...encoding && { encoding },
    etag: `"${size.toString(16)}-${createHash("sha1").update(name).digest("base64").slice(0, 27)}"`,
    mtime: new Date(1_798_000_000_000 + index * 7).toJSON(),
    size,
    path: `../public${name}`,
  }
}
const typical = () => Object.fromEntries(Array.from({ length: 300 }, (_, i) => {
  const name = `/_nuxt/chunk-${i}.${i % 2 ? "js" : "svg"}${i % 5 ? "" : ".br"}`
  return [name, asset(name, i, i % 5 ? undefined : "br")]
}))

test("compact public assets decode to the same map, in the same order", async () => {
  const assets = typical()
  const result = nitroCompactPublicAssetsPlugin().transform(render(assets), DATA_ID)
  const decoded = await evaluate(result!.code)
  assert.equal(JSON.stringify(decoded), JSON.stringify(assets))
  for (const [name, value] of Object.entries(assets)) assert.deepEqual(decoded[name], value)
  assert.ok(result!.code.length < render(assets).length / 2, `${result!.code.length} of ${render(assets).length}`)
})

test("compact public assets answer each kind of first read, and unknown names", async () => {
  const code = `${compactPublicAssets(typical())}\n// `
  const name = "/_nuxt/chunk-1.js"
  assert.equal((await evaluate(`${code}get`))[name]!.path, `../public${name}`)
  assert.equal(name in await evaluate(`${code}has`), true)
  assert.equal(Object.keys(await evaluate(`${code}keys`)).length, 300)
  assert.equal(Object.hasOwn(await evaluate(`${code}own`), name), true)
  assert.equal((await evaluate(`${code}unknown`))["/nope"], undefined)
})

test("compact public assets keep names and fields that do not fit a row", async () => {
  const strange = ["/a b  c.js", "/ünï/✓.svg", "/quote\"'`${x}\\n.js", "/new\nline.js", "/[slug].js", "/tab\t.js", "/__proto__.js"]
  const assets: Record<string, PublicAsset> = Object.fromEntries(strange.map((name, i) => [name, asset(name, i)]))
  assets["/weak.js"] = { ...asset("/weak.js", 3), etag: 'W/"1-abc"' }
  assets["/no-date.js"] = { ...asset("/no-date.js", 4), etag: "", mtime: "" }
  assets["/elsewhere.js"] = { ...asset("/elsewhere.js", 5), path: "../other/e%20.js" }
  assets["/inline.js"] = { ...asset("/inline.js", 6), data: "aGk=" }
  const { type: _type, ...untyped } = asset("/untyped.js", 7)
  assets["/untyped.js"] = untyped as PublicAsset
  assets["/last.js"] = asset("/last.js", 8, "gzip")
  const decoded = await evaluate(compactPublicAssets(assets))
  assert.equal(JSON.stringify(decoded), JSON.stringify(assets))
})

test("compact public assets accept an empty map, skip other modules and reject an unknown shape", async () => {
  const { transform } = nitroCompactPublicAssetsPlugin()
  assert.deepEqual(Object.keys(await evaluate(transform("export default {};", DATA_ID)!.code)), [])
  assert.equal(transform("export default {};", "/other.js"), undefined)
  assert.throws(() => transform("export const assets = {}", DATA_ID), /changed the shape/)
})
