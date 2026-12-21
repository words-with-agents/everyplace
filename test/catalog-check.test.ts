import assert from "node:assert/strict"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { verificationServers } from "../packages/ai-plugins/src/index.ts"
// @ts-expect-error plain JavaScript helper
import { sandbox } from "./connection-setup-helper.mjs"

const cli = ["connections", "check", "--catalog", "--json"]
const tool = (name: string, destructiveHint = false) => ({
  tools: { [name]: { name, annotations: { readOnlyHint: true, destructiveHint } } },
})
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

test("catalog checks validate one read per provider and keep only local outcomes", async t => {
  const box = sandbox(t)
  for (const id of ["gmail", "notion", "github", "linear", "slack"]) {
    box.register(id, verificationServers.get(id))
    box.signIn(id)
  }
  box.status({
    gmail: tool("list_labels"), notion: tool("notion-get-self"), github: tool("get_me"),
    linear: tool("get_user"), slack: tool("slack_search_users"),
  })
  const results = {
    "gmail.list_labels": { structuredContent: { labels: [{ labelId: "INBOX", name: "PRIVATE" }] } },
    "notion.notion-get-self": text({ user: { id: "PRIVATE" }, workspace: { id: "PRIVATE" } }),
    "github.get_me": text({ login: "PRIVATE", id: 1 }),
    "linear.get_user": text({ id: "PRIVATE", name: "PRIVATE" }),
    "slack.slack_search_users": text({ users: [] }),
  }
  box.results(results)
  const success = await box.cli(cli)
  assert.equal(success.code, 0, success.stderr)
  const file = join(box.data, "catalog-check.json")
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, "utf8"), success.stdout)
  assert.doesNotMatch(success.stdout + success.stderr, /PRIVATE/)
  assert.deepEqual(box.toolCalls().map((entry: any) => [entry.path, entry.arguments]), [
    ["gmail.list_labels", {}], ["notion.notion-get-self", {}], ["github.get_me", {}],
    ["linear.get_user", { query: "me" }], ["slack.slack_search_users", { query: "everyplace-check@example.invalid" }],
  ])

  box.results({
    ...results,
    "gmail.list_labels": text({ labels: [] }),
    "notion.notion-get-self": { isError: true, ...text("PRIVATE") },
    "github.get_me": { content: [] },
    "slack.slack_search_users": text({ users: ["PRIVATE"] }),
  })
  const failure = await box.cli(cli)
  assert.equal(failure.code, 1)
  assert.doesNotMatch(failure.stdout + failure.stderr, /PRIVATE/)
  assert.equal(readFileSync(file, "utf8"), failure.stdout)
  assert.deepEqual(JSON.parse(failure.stdout).results.map((r: any) => r.status),
    ["unexpected-response", "read-failed", "unexpected-response", "verified", "unexpected-response"])
})

test("catalog checks skip unsafe tools, ambiguous accounts, changed endpoints and missing sign-in", async t => {
  const box = sandbox(t)
  for (const id of ["gmail", "notion", "github", "linear"]) {
    box.register(id, verificationServers.get(id))
    if (id !== "linear") box.signIn(id)
  }
  box.register("second", verificationServers.get("github"))
  box.register("slack", verificationServers.get("slack") + "?account=PRIVATE")
  box.status({
    gmail: tool("list_labels", true),
    notion: { ...tool("notion-get-self"), httpUrl: "https://mcp.notion.com/other" },
    github: tool("get_me"), slack: tool("slack_search_users"),
  })
  const result = await box.cli(cli)
  assert.equal(result.code, 1)
  assert.deepEqual(box.toolCalls(), [])
  assert.deepEqual(JSON.parse(result.stdout).results.map((r: any) => r.status),
    ["unsupported", "unavailable", "ambiguous", "login-required", "missing"])
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/)
})

test("a local GitHub account never marks the hosted connection verified", async t => {
  const box = sandbox(t)
  box.writeConfig(`[mcp_servers.github]
command = "node"
args = ["${box.env.XDG_DATA_HOME}/everyplace/releases/abc/package/bin/everyplace.mjs", "github", "--login", "PRIVATE", "--repo", "a/b"]
[mcp_servers.other]
command = "node"
args = ["/tmp/everyplace.mjs", "github", "--login", "PRIVATE", "--repo", "a/b"]
`)
  box.status({ github: tool("github_identity"), other: tool("github_identity") })
  box.results({ "github.github_identity": text({ matches: true }) })
  const result = await box.cli(cli)
  assert.equal(result.code, 2)
  const { results } = JSON.parse(result.stdout)
  assert.deepEqual(results.at(-1), { id: "github-local", status: "verified" })
  assert.ok(results.slice(0, -1).every((r: any) => r.status === "missing"))
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/)

  const failed = await box.cli(cli, { env: { FAKE_CODEX_FAIL_START: "1" } })
  assert.equal(failed.code, 1)
  assert.deepEqual(JSON.parse(failed.stdout).results.at(-1), { id: "github-local", status: "unavailable" })
  assert.doesNotMatch(failed.stdout + failed.stderr, /PRIVATE/)
  assert.equal(box.toolCalls().length, 1)
})

test("failed discovery replaces a stale success without exposing Codex errors", async t => {
  const box = sandbox(t)
  box.register("mail", verificationServers.get("gmail"))
  box.signIn("mail")
  box.status({ mail: tool("list_labels") })
  box.results({ "mail.list_labels": text({ labels: [{ labelId: "INBOX" }] }) })
  const file = join(box.data, "catalog-check.json")
  await box.cli(cli)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).results[0].status, "verified")

  const failed = await box.cli(cli, { env: { PATH: join(box.root, "PRIVATE") } })
  assert.equal(failed.code, 1)
  assert.doesNotMatch(failed.stdout + failed.stderr, /PRIVATE/)
  assert.equal(readFileSync(file, "utf8"), failed.stdout)
  assert.ok(JSON.parse(failed.stdout).results.every((r: any) => r.status === "unavailable"))
  assert.equal(box.toolCalls().length, 1)
})
