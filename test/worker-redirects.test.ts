import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { type TestContext, test } from "node:test"
import { gzipSync } from "node:zlib"
import { skillGithubProvider } from "../server/utils/github.ts"
import { importGithub } from "../server/utils/skill-sources.ts"
import { fetchCatalogUpdate } from "../shared/plugin-catalog.ts"

const catalog = {
  version: 1, unavailable: [], notionInstall: false,
  listings: [{ id: "notes", slug: "notes", description: "Keeps notes" }],
}

/** `fetch` as Cloudflare Workers run it: it has no "error" mode. Returns the requests it got. */
function workerFetch(t: TestContext, reply: () => Response) {
  const requests: { url: string; init?: RequestInit }[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.redirect === "error") throw new TypeError("Invalid redirect value, must be one of \"follow\" or \"manual\" (\"error\" won't be implemented since it does not make sense at the edge; use \"manual\" and check the response status code).")
    requests.push({ url, init })
    return reply()
  })
  return requests
}

test("the plugin catalog and GitHub answer on Workers", async t => {
  workerFetch(t, () => Response.json(catalog))
  assert.deepEqual(await fetchCatalogUpdate(), catalog)
  const requests = workerFetch(t, () => Response.json({ default_branch: "main" }))
  const { data } = await (await skillGithubProvider("example")).request("GET", "/repos/team/tools")
  assert.deepEqual(data, { default_branch: "main" })
  assert.equal(new Headers(requests[0]!.init?.headers).get("authorization"), "Bearer example")
  workerFetch(t, () => new Response(gzipSync(Buffer.alloc(1024))))
  assert.deepEqual(await importGithub({ kind: "github", owner: "team", repo: "tools" }), [], "the archive is read, and has no skill")
})

for (const status of [301, 302, 303, 307, 308]) {
  for (const location of ["https://api.github.com/repositories/1", "https://elsewhere.example/"]) {
    test(`a ${status} to ${new URL(location).host} is refused after one request`, async t => {
      let cancelled = 0
      const redirect = () => new Response(new ReadableStream({ cancel() { cancelled++ } }), { status, headers: { location } })

      const catalogRequests = workerFetch(t, redirect)
      await assert.rejects(fetchCatalogUpdate(), /Plugin catalog update unavailable/)
      assert.equal(catalogRequests.length, 1)

      cancelled = 0
      const github = await skillGithubProvider("example")
      for (const method of ["GET", "POST"] as const) {
        const requests = workerFetch(t, redirect)
        await assert.rejects(github.request(method, "/repos/team/tools"), /answered with a redirect/)
        assert.deepEqual(requests.map(({ url }) => url), ["https://api.github.com/repos/team/tools"], "the token goes nowhere else")
      }
      const requests = workerFetch(t, redirect)
      await assert.rejects(importGithub({ kind: "github", owner: "team", repo: "tools" }), { status: 502 })
      assert.equal(requests.length, 1)
      assert.equal(cancelled, 3, "no refused answer stays open")
    })
  }
}

test("nothing that runs on Workers asks fetch for the \"error\" mode", () => {
  const files = globSync("{server,shared,app}/**/*.{ts,mts,js,mjs,vue}", { cwd: new URL("..", import.meta.url) })
  assert.ok(files.length > 100)
  const wrong = files.filter(file => /redirect["']?\s*:\s*["'`]error["'`]/.test(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")))
  assert.deepEqual(wrong, [], "use \"manual\" and check the status")
})
