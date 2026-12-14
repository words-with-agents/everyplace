import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkDiscovery } from "../plugins/everyplace/skills/reddit-search/reddit-search.mjs"

const script = "plugins/everyplace/skills/reddit-search/reddit-search.mjs"
const path = "reddit.search_posts"
const tool = { path, description: "Search public Reddit posts" }
const describe = {
  ...tool,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["q"],
    properties: { q: { type: "string" }, limit: { type: "integer", minimum: 20, maximum: 25 } },
  },
}
const gatewayResult = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

test("decodes gateway search and describe text blocks but does not enable a search", () => {
  const search = gatewayResult([tool, { path: "reddit-ads.search_campaigns" }, { path: "docs.search" }])
  assert.deepEqual(checkDiscovery(search), {
    ok: false, candidate: path, reason: "No matching gateway describe result with an input schema.",
  })
  assert.deepEqual(checkDiscovery(search, gatewayResult(describe)), {
    ok: false,
    candidate: path,
    reason: "No verified public-only Reddit provider is supported. A tool description and input schema do not prove that its results are public.",
  })
})

test("missing, ambiguous and mismatched metadata never permits a search", () => {
  assert.match(checkDiscovery(gatewayResult([])).reason, /No Reddit search tool/)
  assert.match(checkDiscovery(gatewayResult([{ path: "redditads.search_campaigns" }, { path: "reddit.list_posts" }])).reason, /No Reddit search tool/)
  assert.match(checkDiscovery(gatewayResult([tool, { path: "reddit.search_reddit" }])).reason, /More than one/)
  assert.match(checkDiscovery({ ...gatewayResult([tool]), isError: true }).reason, /missing or invalid/)
  assert.match(checkDiscovery(gatewayResult([tool]), gatewayResult({ ...describe, path: "other.search" })).reason, /No matching gateway describe/)
})

test("the CLI stops after discovery and rejects planning and raw post data", t => {
  const directory = mkdtempSync(join(tmpdir(), "reddit-search-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const save = (name: string, value: unknown) => {
    const file = join(directory, name)
    writeFileSync(file, JSON.stringify(gatewayResult(value)))
    return file
  }
  const searchFile = save("search.json", [tool])
  const describeFile = save("describe.json", describe)
  const postsFile = save("posts.json", { posts: [{ title: "Synthetic private title", subreddit_type: "private", permalink: "/r/example/comments/a1/" }] })
  const run = (...args: string[]) => {
    const output = join(directory, "stdout")
    const fd = openSync(output, "w")
    try {
      const { error, status } = spawnSync(process.execPath, [script, ...args], { stdio: ["inherit", fd, "inherit"] })
      assert.ifError(error)
      return { status, stdout: readFileSync(output, "utf8") }
    } finally {
      closeSync(fd)
    }
  }
  const checked = run("check", searchFile, describeFile)
  assert.equal(checked.status, 1)
  assert.match(checked.stdout, /No verified public-only/)
  const raw = run("check", searchFile, postsFile)
  assert.equal(raw.status, 1)
  assert.match(raw.stdout, /No matching gateway describe/)
  assert.doesNotMatch(raw.stdout, /Synthetic private title/)
  const request = JSON.stringify({ query: "fixture" })
  for (const command of [["plan", describeFile, request], ["read", describeFile, request, postsFile]]) {
    const result = run(...command)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
  }
})
