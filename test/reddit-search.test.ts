import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkContract, planSearch, readResult } from "../plugins/everyplace/skills/reddit-search/reddit-search.mjs"

const script = "plugins/everyplace/skills/reddit-search/reddit-search.mjs"
const skill = readFileSync("plugins/everyplace/skills/reddit-search/SKILL.md", "utf8")

// Synthetic `describe` results in the shape Everyplace returns. No Reddit tool is listed today, so these are hypothetical.
const searchTool = {
  path: "reddit.search_reddit",
  description: "Search public Reddit posts.",
  inputSchema: {
    type: "object",
    properties: {
      q: { type: "string", minLength: 1, maxLength: 512 },
      subreddit: { type: "string" },
      sort: { type: "string", enum: ["relevance", "hot", "top", "new", "comments"] },
      t: { type: "string", enum: ["hour", "day", "week", "month", "year", "all"] },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: ["q"],
    additionalProperties: false,
  },
}
const usable = { items: [searchTool, { path: "redditads.search_campaigns", inputSchema: { type: "object", properties: {} } }] }
const contract = checkContract(usable)
const plan = planSearch(contract, { query: "nuxt content migration", subreddit: "r/Nuxt", sort: "new", limit: 3 })
const at = "2026-12-14T12:00:00.000Z"
const text = (value: unknown, isError = false) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError } : {}) })
const listing = (...posts: object[]) => ({ kind: "Listing", data: { children: posts.map(data => ({ kind: "t3", data })) } })
const post = (id: string, extra: object = {}) => ({
  id, title: `Post ${id}`, subreddit: "Nuxt", permalink: `/r/Nuxt/comments/${id}/post_${id}/`,
  created_utc: 1765700000, score: 12, num_comments: 4, author: "someone", selftext: "body text", ...extra,
})

test("no Reddit tool in Everyplace means search is unavailable, not improvised", () => {
  for (const metadata of [{ items: [] }, {}, { items: [{ path: "redditads.search_campaigns" }] }, { items: [{ path: "github.github_search_pulls" }] }]) {
    const result = checkContract(metadata)
    assert.equal(result.ok, false)
    assert.match(result.missing[0], /no Reddit search tool/)
    assert.match(planSearch(result, { query: "nuxt" }).reason, /unavailable/)
  }
})

test("a usable contract maps the tool's own field names and caps results at 25", () => {
  assert.deepEqual(contract, {
    ok: true, path: "reddit.search_reddit",
    fields: { query: "q", limit: "limit", subreddit: "subreddit", sort: "sort", time: "t" },
    enums: { sort: searchTool.inputSchema.properties.sort.enum, time: searchTool.inputSchema.properties.t.enum },
    maxResults: 25,
  })
  assert.deepEqual(plan, { ok: true, path: "reddit.search_reddit", input: { q: "nuxt content migration", limit: 3, subreddit: "Nuxt", sort: "new" }, limit: 3 })
  assert.deepEqual(planSearch(contract, { query: " vue " }).input, { q: "vue", limit: 10 })
})

test("contracts that can't be bounded or might write are rejected", () => {
  const variant = (change: object, props: object = {}) => ({ items: [{ ...searchTool, ...change, inputSchema: { ...searchTool.inputSchema, ...props, ...(change as { inputSchema?: object }).inputSchema } }] })
  const cases: Array<[object, RegExp]> = [
    [variant({}, { additionalProperties: true }), /closed input schema/],
    [variant({}, { required: [] }), /required query/],
    [variant({}, { properties: { q: { type: "string" } } }), /result limit/],
    [variant({}, { properties: { query: { type: "array" }, limit: { type: "integer" } } }), /text query/],
    [variant({}, { required: ["q", "account"] }), /no other required inputs: account/],
    [variant({ path: "reddit.search_and_submit" }), /read-only search/],
    [variant({ inputSchema: undefined }, { type: "string" }), /no input schema/],
    [{ items: [searchTool, { ...searchTool, path: "reddit_two.search" }] }, /more than one/],
  ]
  for (const [metadata, reason] of cases) {
    const result = checkContract(metadata)
    assert.equal(result.ok, false)
    assert.match(result.missing.join("; "), reason)
  }
})

test("requests stay bounded and never target a person", () => {
  const refused = [
    {}, { query: "" }, { query: "x".repeat(201) }, { query: "author:someone" }, { query: "posts by u/someone" },
    { query: "vue", limit: 26 }, { query: "vue", limit: 0 }, { query: "vue", limit: 2.5 },
    { query: "vue", subreddit: "a" }, { query: "vue", subreddit: "../login" }, { query: "vue", subreddit: ["vuejs"] },
    { query: "vue", sort: "controversial" }, { query: "vue", time: "decade" },
    { query: "vue", restrict_sr: true }, { query: "vue", after: "t3_abc" }, { query: "vue", text: "reply" },
  ]
  for (const request of refused) assert.equal(planSearch(contract, request).ok, false, JSON.stringify(request))
  const narrow = checkContract({ items: [{ ...searchTool, inputSchema: { ...searchTool.inputSchema, properties: { query: { type: "string" }, count: { type: "integer", maximum: 5 } }, required: ["query"] } }] })
  assert.equal(narrow.maxResults, 5)
  assert.deepEqual(planSearch(narrow, { query: "vue" }).input, { query: "vue", count: 5 })
  assert.match(planSearch(narrow, { query: "vue", subreddit: "vuejs" }).reason, /subreddit/)
  assert.match(planSearch(narrow, { query: "vue", sort: "new" }).reason, /no listed sort/)
})

test("a login redirect stops the search", () => {
  const redirects = [
    { structuredContent: { status: 302, location: "https://www.reddit.com/login/?dest=%2Fsearch.json" } },
    text({ status: 301, location: "https://www.reddit.com/search.json" }),
    text("Request was redirected to https://www.reddit.com/login/", true),
    text("Please log in to continue", true),
    { status: 307, content: [] },
    text("<!doctype html><title>reddit.com: Log in</title>"),
  ]
  for (const result of redirects) {
    const read = readResult(plan, result, at)
    assert.equal(read.ok, false, JSON.stringify(result))
    assert.equal(read.stop, "login", JSON.stringify(result))
    assert.match(read.reason, /don't retry, sign in/)
    assert.equal("posts" in read, false)
  }
})

test("denied, rate-limited and unusable results stop the search", () => {
  const cases: Array<[object, string]> = [
    [text({ status: 403, message: "Forbidden" }), "denied"],
    [{ structuredContent: { statusCode: 401 } }, "denied"],
    [text({ status: 429 }), "denied"],
    [text("403 Forbidden", true), "denied"],
    [text("You've been blocked by network security."), "denied"],
    [text("Access denied: the connection has no grant for this tool", true), "denied"],
    [text("upstream timeout", true), "error"],
    [text("<html><body>Search results</body></html>"), "page"],
    [text({ kind: "Listing", data: {} }), "error"],
    [text("not json"), "error"],
  ]
  for (const [result, stop] of cases) assert.equal(readResult(plan, result, at).stop, stop, JSON.stringify(result))
})

test("results keep public fields with provenance and drop authors, bodies and foreign links", () => {
  const result = text(listing(
    post("a1"),
    post("b2", { permalink: "https://www.reddit.com/r/vuejs/comments/b2/title/?utm=x" }),
    post("c3", { permalink: "https://evil.example/r/Nuxt/comments/c3/x/" }),
    post("d4", { permalink: "/user/someone/comments/d4/" }),
    post("e5", { over_18: true }),
    { kind: "t1", data: post("f6") },
    post("g7"),
    post("h8"),
  ))
  const read = readResult(plan, result, at)
  assert.equal(read.ok, true)
  assert.deepEqual(read.provenance, { source: "Reddit, through Everyplace", tool: "reddit.search_reddit", input: plan.input, retrievedAt: at })
  assert.deepEqual(read.posts[0], { title: "Post a1", subreddit: "Nuxt", url: "https://www.reddit.com/r/Nuxt/comments/a1/post_a1/", created: "2025-12-14", score: 12, comments: 4 })
  assert.equal(read.posts[1].url, "https://www.reddit.com/r/vuejs/comments/b2/title/")
  assert.deepEqual(read.posts.map((item: { title: string }) => item.title), ["Post a1", "Post b2", "Post g7"])
  assert.equal(read.dropped, 4)
  assert.equal(read.truncated, 1)
  assert.doesNotMatch(JSON.stringify(read), /someone|body text|evil/)
  assert.deepEqual(readResult(plan, { structuredContent: { posts: [post("z9")] } }, at).posts[0].title, "Post z9")
})

test("the script checks, plans and reads, exiting 1 on a stop", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reddit-search-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = (name: string, value: unknown) => {
    writeFileSync(join(dir, name), JSON.stringify(value))
    return join(dir, name)
  }
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { encoding: "utf8" })
  const fails = (args: string[], pattern: RegExp) => assert.throws(() => run(...args), (error: { status: number, stdout: string }) => {
    assert.equal(error.status, 1)
    assert.match(error.stdout, pattern)
    return true
  })
  const metadata = file("describe.json", usable)
  const request = JSON.stringify({ query: "nuxt", limit: 2 })
  fails(["check", file("empty.json", { items: [] })], /no Reddit search tool/)
  assert.equal(JSON.parse(run("check", metadata)).path, "reddit.search_reddit")
  assert.deepEqual(JSON.parse(run("plan", metadata, request)).input, { q: "nuxt", limit: 2 })
  assert.equal(JSON.parse(run("read", metadata, request, file("ok.json", text(listing(post("a1")))))).posts.length, 1)
  fails(["read", metadata, request, file("login.json", text("Redirected to https://www.reddit.com/login/", true))], /"stop": "login"/)
  fails(["read", metadata, request, file("denied.json", text({ status: 403 }))], /"stop": "denied"/)
  assert.throws(() => run("search", metadata), { status: 2 })
})

test("the skill keeps to Everyplace, one bounded read and a safe stop", () => {
  assert.match(skill, /reddit-search\.mjs check/)
  assert.match(skill, /Pass the printed `path` and `input` to Everyplace `call` unchanged/)
  assert.match(skill, /don't fetch `reddit\.com`/)
  assert.match(skill, /Never post, comment, vote/)
  assert.match(skill, /Don't retry, sign in, ask for credentials/)
  assert.match(skill, /leaves out authors/)
  for (const [, example] of skill.matchAll(/plan <file> '([^']+)'/g)) assert.equal(planSearch(contract, JSON.parse(example!)).ok, true)
})
