import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { rankEntries } from "../shared/command-palette.ts"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { checkPublishPaths, serveGithub as serve } from "../cli/src/github.mjs"

// @ts-expect-error plain JavaScript package
import { rejection } from "../cli/src/rejection.mjs"

const SECRET = "secret-commit-body"
const rootTree = "1".repeat(40)
const docsTree = "2".repeat(40)
const fileSha = (index: number) => index.toString(16).padStart(40, "0")
const gitPath = (kind: string, sha: string) => `repos/acme/widgets/git/${kind}/${sha}`
const gitUrl = (kind: string, sha: string) => `https://api.github.com/${gitPath(kind, sha)}`
const repoBody = { full_name: "acme/widgets", private: true, visibility: "private", default_branch: "main", description: "Widgets", archived: false, pushed_at: "2026-01-02T03:04:05Z", language: "TypeScript", html_url: "https://github.com/acme/widgets", owner: { login: "acme" }, token: SECRET }
const commitBody = [{ sha: "a".repeat(40), html_url: "https://github.com/acme/widgets/commit/aaa", commit: { tree: { sha: rootTree }, message: "feat: add widget\n\nbody", author: { name: "Someone", email: "x@y.z", date: "2026-01-02T03:04:05Z" } } }]

const treeBody = (sha: string, tree: unknown[]) => ({ sha, url: gitUrl("trees", sha), truncated: false, tree })
const entry = (path: string, sha: string, mode = "100644", type = "blob") => ({ path, sha, mode, type })
const blobBody = (sha: string, content: string | Buffer, extra: Record<string, unknown> = {}) => ({
  sha, url: gitUrl("blobs", sha), size: Buffer.from(content).length, encoding: "base64", content: Buffer.from(content).toString("base64"), ...extra,
})

type Run = (args: string[], token?: string) => Promise<string>
// The gh token stays the same unless a test answers "auth token" itself.
const serveGithub = ({ run, ...options }: { run: Run, [option: string]: unknown }) => serve({
  ...options, run: async (args: string[], token?: string) => (args[0] === "auth" ? "token-octo\n" : run(args, token)),
})

function fakeGh(user = "Octo", bodies: Record<string, unknown> = {}) {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    const path = args.at(-1)
    if (path !== undefined && Object.hasOwn(bodies, path)) return JSON.stringify(bodies[path])
    if (path === "user") return JSON.stringify({ login: user })
    if (path === "repos/acme/widgets") return JSON.stringify(repoBody)
    if (path === "repos/acme/widgets/commits?per_page=1") return JSON.stringify(commitBody)
    throw new Error(`unexpected ${args.join(" ")} ${SECRET}`)
  }
  return { calls, run }
}

async function session(requests: unknown[], options: { login?: string, repo?: string | string[], user?: string, raw?: string[], files?: string[], bodies?: Record<string, unknown> } = {}) {
  const gh = fakeGh(options.user, options.bodies)
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ""
  output.on("data", (chunk) => (text += chunk))
  const done = serveGithub({ login: options.login ?? "octo", repo: options.repo ?? "acme/widgets", files: options.files, input, output, run: gh.run })
  for (const request of requests) input.write(JSON.stringify(request) + "\n")
  for (const line of options.raw ?? []) input.write(line + "\n")
  input.end()
  await done
  const replies = text.split("\n").filter(Boolean).map((line) => JSON.parse(line))
  return { replies, text, calls: gh.calls }
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, params })
const call = (id: number, name: string, args: unknown = {}) => rpc(id, "tools/call", { name, arguments: args })
const payload = (reply: { result: { content: { text: string }[] } }) => JSON.parse(reply.result.content[0].text)

test("initialize, tools/list and ping speak MCP over stdio", async () => {
  const { replies, calls } = await session([
    rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    rpc(2, "tools/list"),
    rpc(3, "ping"),
  ])
  assert.equal(replies.length, 3)
  assert.equal(replies[0].result.protocolVersion, "2025-06-18")
  assert.ok(replies[0].result.capabilities.tools)
  assert.deepEqual(replies[1].result.tools.map((tool: { name: string }) => tool.name), ["github_identity", "github_repo", "github_last_commit", "github_open_pulls", "github_pull", "github_search_pulls", "github_open_issues", "github_issue", "github_runs", "github_run_jobs"])
  for (const tool of replies[1].result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(tool.inputSchema.properties.repo?.enum, tool.name === "github_identity" ? undefined : ["acme/widgets"])
    assert.equal(tool.annotations.readOnlyHint, true)
    assert.equal(typeof tool.annotations.title, "string")
    assert.equal(tool.title, undefined)
  }
  assert.deepEqual(replies[2].result, {})
  assert.equal(calls.length, 0)
})

test("gateway searches find GitHub pull request tools by full name or abbreviation", async () => {
  const { replies } = await session([rpc(1, "tools/list")])
  const entries = replies[0].result.tools.map((tool: { name: string, description: string }) => ({
    label: `github.${tool.name}`, keywords: tool.description,
  }))
  for (const [query, name] of [
    ["github open PRs", "github_open_pulls"],
    ["github list pull requests", "github_open_pulls"],
    ["github PR checks", "github_pull"],
    ["github pull request checks", "github_pull"],
    ["search github pull requests", "github_search_pulls"],
    ["github search PRs", "github_search_pulls"],
    ["github search PR titles", "github_search_pulls"],
    ["github issues", "github_open_issues"],
    ["github issue comments", "github_issue"],
    ["github actions workflow runs", "github_runs"],
    ["github job timings", "github_run_jobs"],
  ]) {
    assert.equal(rankEntries(entries, query)[0]?.label, `github.${name}`, query)
  }
})

test("identity reports whether the signed-in account is the expected one", async () => {
  const { replies, calls } = await session([call(1, "github_identity")])
  assert.deepEqual(payload(replies[0]), { expected: "octo", authenticated: "Octo", matches: true })
  assert.deepEqual(calls, [["api", "--hostname", "github.com", "--method", "GET", "user"]])
})

test("a used-up REST quota is named with its reset time instead of a sign-in problem", async () => {
  const limited = (core: object | null) => async (args: string[]) => {
    if (args.at(-1) === "rate_limit" && core) return JSON.stringify(core)
    throw Object.assign(new Error("Command failed"), { stderr: `gh: API rate limit exceeded for user ID 1234567. ${SECRET} (HTTP 403)` })
  }
  const identity = async (run: (args: string[]) => Promise<string>) => {
    const input = new PassThrough()
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => (text += chunk))
    const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
    input.end(JSON.stringify(call(1, "github_identity")) + "\n")
    await done
    assert.ok(!text.includes(SECRET) && !text.includes("1234567"))
    return JSON.parse(text).result
  }
  assert.deepEqual(await identity(limited({ remaining: 0, reset: Date.UTC(2026, 11, 24, 19, 45) / 1000 })), { isError: true, content: [{ type: "text",
    text: "429: GitHub's REST quota for this account is used up until 19:45 UTC. The sign-in is fine, and GraphQL has its own quota." }] })
  for (const core of [{ remaining: 12, reset: 1 }, null]) {
    assert.equal((await identity(limited(core))).content[0].text, "429: GitHub's REST quota for this account is limited for a few minutes. The sign-in is fine, and GraphQL has its own quota.")
  }
})

test("a used-up search quota is named with its own reset time, not the one for other reads", async () => {
  // Other reads still work and reset at 19:45. Search is used up until 19:02, unless its quota cannot be read.
  const search = (known: boolean) => async (args: string[]) => {
    const path = args.at(-1)!
    if (path === "user") return JSON.stringify({ login: "Octo" })
    if (path === "rate_limit" && args.includes(".resources.core | {remaining, reset}")) return JSON.stringify({ remaining: 0, reset: Date.UTC(2026, 11, 24, 19, 45) / 1000 })
    if (path === "rate_limit" && known) return JSON.stringify({ remaining: 0, reset: Date.UTC(2026, 11, 24, 19, 2) / 1000 })
    throw Object.assign(new Error("Command failed"), { stderr: `gh: API rate limit exceeded for user ID 1234567. ${SECRET} (HTTP 403)` })
  }
  const said = async (run: (args: string[]) => Promise<string>) => {
    const input = new PassThrough()
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => (text += chunk))
    const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
    input.end(JSON.stringify(call(1, "github_search_pulls", { title: "Test change" })) + "\n")
    await done
    assert.ok(!text.includes(SECRET) && !text.includes("1234567"))
    return JSON.parse(text).result.content[0].text
  }
  assert.equal(await said(search(true)), "429: GitHub's search quota for this account is used up until 19:02 UTC. The sign-in is fine, and other reads have their own quota.")
  assert.equal(await said(search(false)), "429: GitHub's search quota for this account is limited for a few minutes. The sign-in is fine, and other reads have their own quota.")
})

test("repo metadata and last commit come from the pinned repository after an identity check", async () => {
  const { replies, calls, text } = await session([call(1, "github_repo"), call(2, "github_last_commit")])
  const byId = [...replies].sort((a, b) => a.id - b.id)
  assert.deepEqual(payload(byId[0]), { fullName: "acme/widgets", visibility: "private", defaultBranch: "main", description: "Widgets", archived: false, pushedAt: "2026-01-02T03:04:05Z", language: "TypeScript", url: "https://github.com/acme/widgets" })
  assert.deepEqual(payload(byId[1]), { sha: "a".repeat(40), subject: "feat: add widget", date: "2026-01-02T03:04:05Z", url: "https://github.com/acme/widgets/commit/aaa" })
  assert.ok(!text.includes(SECRET) && !text.includes("x@y.z"))
  const paths = calls.map((args) => args.at(-1))
  assert.deepEqual([...paths].sort(), ["repos/acme/widgets", "repos/acme/widgets/commits?per_page=1", "user", "user"])
  assert.ok(paths.indexOf("user") < paths.indexOf("repos/acme/widgets"))
  assert.ok(paths.indexOf("user") < paths.indexOf("repos/acme/widgets/commits?per_page=1"))
  for (const args of calls) assert.deepEqual(args.slice(0, 4), ["api", "--hostname", "github.com", "--method"])
})

test("a request with U+2028 and U+2029 inside a string is one request", async () => {
  const { replies } = await session([{ ...rpc(1, "ping"), params: { _meta: { note: "before\u2028middle\u2029after" } } }])
  assert.deepEqual(replies, [{ jsonrpc: "2.0", id: 1, result: {} }])
})

test("a different signed-in account is refused before any repository read", async () => {
  const { replies, calls, text } = await session([call(1, "github_repo"), call(2, "github_last_commit")], { user: "intruder" })
  for (const reply of replies) {
    assert.equal(reply.result.isError, true)
    assert.match(reply.result.content[0].text, /not the expected/)
  }
  assert.deepEqual(calls.map((args) => args.at(-1)), ["user", "user"])
  assert.ok(!text.includes("acme/widgets"))
})

test("no other repository, host or command can be asked for", async () => {
  const { replies, calls } = await session([
    call(1, "github_repo", { repo: "other/thing" }),
    call(2, "github_identity", { hostname: "evil.example" }),
    call(3, "github_last_commit", { args: ["--hostname", "x"] }),
    call(4, "github_repo", []),
    call(5, "github_repo", null),
  ])
  assert.deepEqual(replies.slice(0, 3).map((reply) => reply.error.code), [-32602, -32602, -32602])
  assert.equal(replies[3].error.code, -32602)
  assert.equal(replies[4].error.code, -32602)
  assert.equal(calls.length, 0)
})

test("a read can name any repository passed as --repo, and none besides", async () => {
  const gadgets = { ...repoBody, full_name: "acme/gadgets" }
  const { replies, calls } = await session([
    rpc(1, "tools/list"), call(2, "github_repo"), call(3, "github_repo", { repo: "acme/gadgets" }), call(4, "github_repo", { repo: "acme/secret" }),
    call(5, "github_read_file", { path: "README.md", repo: "acme/gadgets" }),
  ], { repo: ["acme/widgets", "acme/gadgets"], files: ["README.md"], bodies: { "repos/acme/gadgets": gadgets } })
  const byId = [...replies].sort((a, b) => a.id - b.id)
  for (const tool of byId[0].result.tools) {
    const pinned = ["github_identity", "github_read_file"].includes(tool.name)
    assert.deepEqual(tool.inputSchema.properties.repo?.enum, pinned ? undefined : ["acme/widgets", "acme/gadgets"], tool.name)
  }
  assert.deepEqual([payload(byId[1]).fullName, payload(byId[2]).fullName], ["acme/widgets", "acme/gadgets"])
  assert.deepEqual([byId[3].error.code, byId[4].error.code], [-32602, -32602])
  assert.deepEqual(calls.map(args => args.at(-1)).sort(), ["repos/acme/gadgets", "repos/acme/widgets", "user", "user"])
})

test("owner/* reads any repository of that owner, without regard to case, and no other owner", async () => {
  const gadgets = { ...repoBody, full_name: "acme/gadgets" }
  const named = (...names: unknown[]) => names.map((repo, id) => call(id, "github_repo", { repo }))
  const options = { repo: ["beta/tools", "acme/*"], bodies: { "repos/acme/gadgets": gadgets, "repos/acme/Gadgets": gadgets, "repos/beta/tools": { ...repoBody, full_name: "beta/tools" } } }
  const good = await session([...named("acme/gadgets", "ACME/Gadgets", "Beta/Tools"), call(3, "github_repo")], options)
  assert.deepEqual(good.replies.sort((a, b) => a.id - b.id).map(reply => payload(reply).fullName), ["acme/gadgets", "acme/gadgets", "beta/tools", "beta/tools"])
  const bad = await session(named(
    "other/gadgets", "beta/secret", "acme", "acme/", "/gadgets", "acme/..", "acme/.", "acme/*", "../acme/gadgets", "acme/../other/gadgets", "acme/gadgets/pulls", "acme/gadgets?x=1",
    "acme/gadgets#x", "acme/%2e%2e", "acme/a b", "acme/gadgets\n", "acme\\gadgets", " acme/gadgets", "https://github.com/acme/gadgets", `acme/${"a".repeat(101)}`, "", null, 1, ["acme/gadgets"],
  ), options)
  assert.ok(bad.replies.every(reply => reply.error.code === -32602))
  assert.equal(bad.calls.length, 0)
})

test("with owner/* the repo argument is a pattern that names the choices, and required without an exact repository", async () => {
  const list = async (repo: string[], files?: string[]) => (await session([rpc(1, "tools/list")], { repo, files })).replies[0].result.tools
  const [identity, ...tools] = await list(["acme/*", "beta/tools"], ["README.md"])
  const file = tools.pop()
  assert.deepEqual([identity.inputSchema.properties, Object.keys(file.inputSchema.properties)], [{}, ["path"]])
  assert.match(file.description, /beta\/tools/)
  for (const { inputSchema: { properties: { repo }, required = [] } } of tools) {
    assert.equal(repo.enum, undefined)
    assert.match("acme/gadgets", new RegExp(repo.pattern, "u"))
    assert.equal(repo.description, "One of acme/*, beta/tools, where * is any name. Defaults to beta/tools.")
    assert.ok(!required.includes("repo"))
  }
  const [alone, ...needed] = await list(["acme/*"])
  assert.equal(alone.inputSchema.required, undefined)
  for (const { inputSchema } of needed) assert.equal(inputSchema.required[0], "repo")
  const { replies, calls } = await session([call(1, "github_repo"), call(2, "github_identity")], { repo: "acme/*" })
  assert.equal(replies.find(reply => reply.id === 1).error.message, "Pass repo.")
  assert.equal(payload(replies.find(reply => reply.id === 2)).matches, true)
  assert.equal(calls.length, 1)
})

test("a repository that moved to another owner is not read through the redirect, even when a page is empty", async () => {
  const names = ["github_repo", "github_last_commit", "github_open_pulls", "github_runs", "github_run_jobs", "github_open_issues", "github_search_pulls"]
  for (const repo of ["acme/widgets", "acme/*"]) {
    for (const full_name of ["other/widgets", "acme/renamed"]) {
      const bodies = {
        "repos/acme/widgets": { ...repoBody, full_name }, "repos/acme/widgets/commits?per_page=1": [{ ...commitBody[0], html_url: `https://github.com/${full_name}/commit/aaa` }],
        "repos/acme/widgets/pulls?state=open&per_page=20&page=1": [], "repos/acme/widgets/actions/runs?per_page=50&page=1": { total_count: 77, workflow_runs: [] },
        "search/issues?q=repo%3Aacme%2Fwidgets+is%3Aissue+is%3Aopen&sort=created&per_page=20&page=1": { total_count: 77, items: [] },
        "search/issues?q=repo%3Aacme%2Fwidgets+is%3Apr+in%3Atitle+%22Test%22&per_page=20&page=1": { total_count: 77, items: [] },
        "repos/acme/widgets/actions/runs/5/jobs?per_page=30&page=1": { total_count: 77, jobs: [] },
      }
      const { replies, text } = await session(names.map((name, id) => call(id, name, { repo: "acme/widgets", ...(name === "github_search_pulls" && { title: "Test" }), ...(name === "github_run_jobs" && { run: 5 }) })), { repo, bodies })
      assert.equal(replies.length, names.length)
      for (const { result } of replies) assert.deepEqual(result, { isError: true, content: [{ type: "text", text: "The repository has moved. Check the configured owner and name." }] })
      assert.ok(!text.includes(full_name) && !text.includes("77"))
    }
  }
})

test("references from any repository of an allowed owner are told, and others only counted", async () => {
  const from = (repo: string) => ({ event: "cross-referenced", source: { issue: { repository_url: `https://api.github.com/repos/${repo}`, number: 9, title: "Fix", state: "open" } } })
  const path = "repos/acme/widgets/issues/8"
  const { replies } = await session([call(1, "github_issue", { number: 8, repo: "acme/widgets" })], { repo: "acme/*", bodies: {
    [path]: { repository_url: "https://api.github.com/repos/acme/widgets", labels: [], number: 8 }, [`${path}/timeline?per_page=30&page=1`]: [from("acme/gadgets"), from("other/gadgets")],
  } })
  const { timeline, hiddenReferences } = payload(replies[0])
  assert.deepEqual([timeline.map((item: { repo: string }) => item.repo), hiddenReferences], [["acme/gadgets"], 1])
})

test("overlapping reads keep their own token when the same login changes credentials", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const tokens: (string | undefined)[] = []
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let current = "first"
  const run = async (args: string[], token?: string) => {
    if (args[0] === "auth") return current
    if (args.at(-1) === "user") return JSON.stringify({ login: "octo" })
    if (args.at(-1)?.includes("/pulls?")) {
      started.resolve()
      await resume.promise
      return "[]"
    }
    tokens.push(token)
    resume.resolve()
    return JSON.stringify(repoBody)
  }
  const done = serve({ login: "octo", repo: "acme/widgets", input, output, run })
  input.write(JSON.stringify(call(1, "github_open_pulls")) + "\n")
  await started.promise
  current = "second"
  input.end(JSON.stringify(call(2, "github_repo")) + "\n")
  await done
  assert.deepEqual(tokens, ["second", "first"])
})

test("every read runs with the token GitHub confirmed, even if the gh account changes in between", async () => {
  let signedIn = "octo"
  const reads: (string | undefined)[] = []
  const run = async (args: string[], token?: string) => {
    if (args[0] === "auth") return `token-${signedIn}\n`
    if (args.at(-1) === "user") {
      const login = token?.replace("token-", "") ?? signedIn
      signedIn = "intruder"
      return JSON.stringify({ login })
    }
    reads.push(token)
    return JSON.stringify(repoBody)
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const done = serve({ login: "octo", repo: "acme/widgets", input, output, run })
  input.write(JSON.stringify(call(1, "github_repo")) + "\n")
  await new Promise(resolve => setTimeout(resolve, 20))
  input.end(JSON.stringify(call(2, "github_repo")) + "\n")
  await done
  const [first, second] = output.read().toString().trim().split("\n").map((line: string) => JSON.parse(line))
  assert.equal(payload(first).fullName, "acme/widgets")
  assert.match(second.result.content[0].text, /not the expected/)
  assert.deepEqual(reads, ["token-octo"])
})

test("a missing permission and a missing item are named, without GitHub's own text", async () => {
  for (const [status, reason] of [[403, /GitHub refused this read .*403.*lacks a permission/], [404, /^404: .*cannot see it/]] as const) {
    const input = new PassThrough()
    const output = new PassThrough()
    const run = async (args: string[]) => {
      if (args.at(-1) === "user") return JSON.stringify({ login: "octo" })
      throw Object.assign(new Error("Command failed"), { stderr: `gh: Resource not accessible ${SECRET} (HTTP ${status})` })
    }
    const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
    input.end(JSON.stringify(call(1, "github_runs")) + "\n")
    await done
    const { result } = JSON.parse(output.read().toString())
    assert.equal(result.isError, true)
    if (status === 403) {
      // The gateway screens tool failures before showing them to the agent.
      assert.deepEqual(rejection(result), { code: "GITHUB_PERMISSION_DENIED", reason: result.content[0].text })
    }
    assert.match(result.content[0].text, reason)
    assert.ok(!result.content[0].text.includes(SECRET))
  }
})

test("protocol errors: bad JSON, bad request, unknown method and tool", async () => {
  const { replies } = await session([
    rpc(1, "resources/list"),
    rpc(2, "tools/call", { name: "github_delete" }),
    rpc(3, "tools/call", "nope"),
    rpc(6, "tools/call", { name: ["github_repo"] }),
    { jsonrpc: "1.0", id: 4, method: "ping" },
    [rpc(5, "ping")],
  ], { raw: ["{not json"] })
  assert.deepEqual(replies.map((reply) => reply.error.code), [-32601, -32602, -32602, -32602, -32600, -32600, -32700])
  assert.equal(replies[6].id, null)
})

test("a repository transfer requires the operator to update the pinned name", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const run = async (args: string[]) => (await fakeGh().run(args)).replaceAll("acme/widgets", "other/widgets")
  const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
  input.end([call(1, "github_repo"), call(2, "github_last_commit")].map(item => JSON.stringify(item)).join("\n"))
  await done
  const replies = output.read().toString().trim().split("\n")
  assert.equal(replies.length, 2)
  for (const line of replies) {
    assert.equal(JSON.parse(line).result.isError, true)
    assert.ok(!line.includes("other/widgets"))
  }
})

test("gh failures return a fixed message, never the raw error", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ""
  output.on("data", (chunk) => (text += chunk))
  const run = async () => { throw new Error(`token ${SECRET} leaked`) }
  const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
  input.end(JSON.stringify(call(1, "github_repo")) + "\n")
  await done
  assert.equal(JSON.parse(text).result.isError, true)
  assert.ok(!text.includes(SECRET))
})

test("everyplace github accepts one valid login and only owner/name repos", async () => {
  const none = new PassThrough().end()
  const output = new PassThrough()
  const bad = [
    ["github"], ["github", "--login", "octo"], ["github", "--repo", "acme/widgets"],
    ["github", "--login", "octo", "--repo", "acme"], ["github", "--login", "octo", "--repo", "acme/widgets/extra"],
    ["github", "--login", "octo", "--repo", "../etc"], ["github", "--login=-bad", "--repo", "acme/widgets"],
    ["github", "--login", "octo", "--repo", "acme/widgets", "--server", "https://x"],
    ["github", "--login", "octo", "--repo", "acme/widgets", "extra"],
    ...["acme/w*", "*/*", "*/widgets", "acme/*/widgets", "acme/**", "../*", "*"].map(repo => ["github", "--login", "octo", "--repo", "acme/widgets", "--repo", repo]),
    ["github", "--repo", "acme/*"], ["github", "--login", "octo", "--repo", "acme/*", "--file", "README.md"],
    ["github", "--login", "octo", "--repo", "acme/widgets", "--peer", "other"],
  ]
  for (const argv of bad) await assert.rejects(main(argv, { input: none, output }), /everyplace github --login/)
})

test("the everyplace binary serves the tools through the gh on PATH, without shell or network", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-gh-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, "calls.log")
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in\n  "auth token"*) echo token-octo;;\n  *" user") echo '{"login":"octo"}';;\n  *) echo '${JSON.stringify(repoBody)}';;\nesac\n`)
  chmodSync(join(dir, "gh"), 0o755)
  const child = spawn(process.execPath, [new URL("../cli/bin/everyplace.mjs", import.meta.url).pathname, "github", "--login", "Octo", "--repo", "acme/widgets"], { env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, GH_HOST: "evil.example" } })
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk) => (out += chunk))
  child.stderr.on("data", (chunk) => (err += chunk))
  child.stdin.end(JSON.stringify(call(1, "github_repo")) + "\n")
  const code = await new Promise((resolve) => child.on("close", resolve))
  assert.equal(code, 0)
  assert.equal(err, "")
  assert.equal(JSON.parse(out).result.isError, undefined)
  assert.equal(JSON.parse(JSON.parse(out).result.content[0].text).fullName, "acme/widgets")
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["auth token --hostname github.com", "api --hostname github.com --method GET user", "api --hostname github.com --method GET repos/acme/widgets"])
})

const selected = ["README.md", "docs/guide.md"]
const readFile = (id: number, path: unknown) => call(id, "github_read_file", { path })

test("without --file the file tool does not exist and behaviour is unchanged", async () => {
  const { replies, calls } = await session([rpc(1, "tools/list"), readFile(2, "README.md")])
  assert.ok(!replies[0].result.tools.some((tool: { name: string }) => tool.name === "github_read_file"))
  assert.equal(replies[1].error.code, -32602)
  assert.equal(calls.length, 0)
  await assert.rejects(serve({ login: "octo", repo: "acme/widgets", files: ["../x"], input: new PassThrough().end(), output: new PassThrough() }), /everyplace github/)
})

test("--file exposes github_read_file with an enum of exactly those paths", async () => {
  const { replies } = await session([rpc(1, "tools/list")], { files: [...selected, "README.md"] })
  const tool = replies[0].result.tools.find((item: { name: string }) => item.name === "github_read_file")
  assert.deepEqual(tool.inputSchema.properties.path.enum, selected)
  assert.deepEqual(tool.inputSchema.required, ["path"])
  assert.equal(tool.annotations.readOnlyHint, true)
  assert.equal(typeof tool.annotations.title, "string")
})

test("a selected small UTF-8 file is read after the identity check", async () => {
  const treePath = gitPath("trees", rootTree)
  const docsPath = gitPath("trees", docsTree)
  const blobPath = gitPath("blobs", fileSha(1))
  const bodies = {
    [treePath]: treeBody(rootTree, [entry("docs", docsTree, "040000", "tree")]),
    [docsPath]: treeBody(docsTree, [entry("guide.md", fileSha(1), "100755")]),
    [blobPath]: blobBody(fileSha(1), "\uFEFFhéllo\n"),
  }
  const { replies, calls } = await session([readFile(1, "docs/guide.md")], { files: selected, bodies })
  assert.deepEqual(payload(replies[0]), { path: "docs/guide.md", size: 10, content: "\uFEFFhéllo\n" })
  assert.deepEqual(calls.map((args) => args.at(-1)), ["user", "repos/acme/widgets/commits?per_page=1", treePath, docsPath, blobPath])
  for (const args of calls) assert.deepEqual(args.slice(0, -1), ["api", "--hostname", "github.com", "--method", "GET"])
})

test("unselected paths, traversal and extra arguments never reach gh", async () => {
  const { replies, calls } = await session([
    readFile(1, "secrets.md"), readFile(2, "../README.md"), readFile(3, "docs/"), readFile(4, undefined),
    call(5, "github_read_file", { path: "README.md", ref: "other" }), call(6, "github_read_file", {}), call(7, "github_read_file"),
  ], { files: selected })
  assert.deepEqual(replies.map((reply) => reply.error.code), Array(7).fill(-32602))
  assert.equal(calls.length, 0)
})

test("invalid --file values are rejected", async () => {
  for (const file of ["../x", "/etc/passwd", "a//b", "a/../b", "a\\b", "", "dir/.", "a b"]) {
    await assert.rejects(serveGithub({ login: "octo", repo: "acme/widgets", files: [file], input: new PassThrough().end(), output: new PassThrough() }), /everyplace github/, file)
  }
})

test("only exact regular files are eligible for a blob read", async () => {
  const treePath = gitPath("trees", rootTree)
  const bodies = {
    [treePath]: treeBody(rootTree, [
      entry("dir", docsTree, "040000", "tree"), entry("link", fileSha(1), "120000"),
      entry("module", fileSha(2), "160000", "commit"), entry("README.md", fileSha(3)),
    ]),
  }
  const files = ["dir", "link", "link/file.md", "module", "readme.md", "missing.md"]
  const { replies, calls } = await session(files.map((path, index) => readFile(index + 1, path)), { files, bodies })
  assert.deepEqual(replies.map((reply) => reply.result.isError), files.map(() => true))
  assert.deepEqual(
    calls.map((args) => args.at(-1)).filter(path => path !== "user").sort(),
    [...files.map(() => "repos/acme/widgets/commits?per_page=1"), treePath],
  )
})

test("an incomplete Git tree cannot authorize a blob read", async () => {
  const treePath = gitPath("trees", rootTree)
  const bodies = { [treePath]: { ...treeBody(rootTree, [entry("README.md", fileSha(1))]), truncated: true } }
  const { replies, calls } = await session([readFile(1, "README.md")], { files: selected, bodies })
  assert.equal(replies[0].result.isError, true)
  assert.deepEqual(calls.map((args) => args.at(-1)), ["user", "repos/acme/widgets/commits?per_page=1", treePath])
})

test("regular blobs must be small UTF-8 text with matching sizes", async () => {
  const files = ["nul.txt", "invalid.txt", "big.txt", "liar.txt", "ok.txt"]
  const bodies = {
    [gitPath("trees", rootTree)]: treeBody(rootTree, files.map((path, index) => entry(path, fileSha(index + 1)))),
    [gitPath("blobs", fileSha(1))]: blobBody(fileSha(1), Buffer.from([0x68, 0, 0x69])),
    [gitPath("blobs", fileSha(2))]: blobBody(fileSha(2), Buffer.from([0xff, 0xfe, 0x41])),
    [gitPath("blobs", fileSha(3))]: blobBody(fileSha(3), "a".repeat(64 * 1024 + 1)),
    [gitPath("blobs", fileSha(4))]: blobBody(fileSha(4), "abc", { size: 2 }),
    [gitPath("blobs", fileSha(5))]: blobBody(fileSha(5), "a".repeat(64 * 1024)),
  }
  const { replies } = await session(files.map((path, index) => readFile(index + 1, path)), { files, bodies })
  const byId = [...replies].sort((a, b) => a.id - b.id)
  assert.deepEqual(byId.map((reply) => reply.result.isError), [true, true, true, true, undefined])
  assert.equal(payload(byId[4]).content.length, 64 * 1024)
})

test("a repository redirect or foreign host in Git read responses is refused", async () => {
  const files = ["a.md", "b.md", "c.md"]
  const bodies = {
    [gitPath("trees", rootTree)]: treeBody(rootTree, files.map((path, index) => entry(path, fileSha(index + 1)))),
    [gitPath("blobs", fileSha(1))]: blobBody(fileSha(1), "x", { url: gitUrl("blobs", fileSha(1)).replace("acme/widgets", "other/widgets") }),
    [gitPath("blobs", fileSha(2))]: blobBody(fileSha(2), "x", { url: gitUrl("blobs", fileSha(2)).replace("api.github.com", "evil.example") }),
    [gitPath("blobs", fileSha(3))]: blobBody(fileSha(3), "x", { url: undefined }),
  }
  const { replies, text } = await session(files.map((path, index) => readFile(index + 1, path)), { files, bodies })
  assert.deepEqual(replies.map((reply) => reply.result.isError), [true, true, true])
  assert.ok(!text.includes("other/widgets") && !text.includes("evil.example"))
})

test("a different signed-in account cannot read files", async () => {
  const { replies, calls } = await session([readFile(1, "README.md")], { files: ["README.md"], user: "intruder" })
  assert.equal(replies[0].result.isError, true)
  assert.deepEqual(calls.map((args) => args.at(-1)), ["user"])
})

test("cached Git trees and blobs skip repeat fetches but still verify identity and HEAD first", async () => {
  const treePath = gitPath("trees", rootTree)
  const docsPath = gitPath("trees", docsTree)
  const blob1 = gitPath("blobs", fileSha(1))
  const blob2 = gitPath("blobs", fileSha(2))
  const nextRootTree = "3".repeat(40)
  const nextTreePath = gitPath("trees", nextRootTree)
  const blob3 = gitPath("blobs", fileSha(3))
  const bodies: Record<string, unknown> = {
    [treePath]: treeBody(rootTree, [entry("docs", docsTree, "040000", "tree")]),
    [docsPath]: treeBody(docsTree, [entry("a.md", fileSha(1)), entry("b.md", fileSha(2))]),
    [blob1]: blobBody(fileSha(1), "alpha\n"),
    [blob2]: blobBody(fileSha(2), "beta\n"),
    [nextTreePath]: treeBody(nextRootTree, [entry("docs", docsTree, "040000", "tree"), entry("README.md", fileSha(3))]),
    [blob3]: blobBody(fileSha(3), "updated\n"),
  }
  let currentUser = "Octo"
  let currentTree = rootTree
  const calls: string[][] = []
  const run = async (args: string[]) => {
    if (args[0] === "auth") return `token-${currentUser}\n`
    calls.push(args)
    const path = args.at(-1)!
    if (path === "user") return JSON.stringify({ login: currentUser })
    if (path === "repos/acme/widgets/commits?per_page=1") {
      return JSON.stringify([{ ...commitBody[0], commit: { ...commitBody[0].commit, tree: { sha: currentTree } } }])
    }
    if (Object.hasOwn(bodies, path)) return JSON.stringify(bodies[path])
    throw new Error(`unexpected ${path}`)
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const lines: string[] = []
  let buffer = ""
  const waitReply = () => new Promise<ReturnType<typeof JSON.parse>>(resolve => {
    const check = () => {
      const nl = buffer.indexOf("\n")
      if (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        lines.push(line)
        resolve(JSON.parse(line))
        return true
      }
      return false
    }
    if (check()) return
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString()
      if (check()) output.off("data", onData)
    }
    output.on("data", onData)
  })
  const done = serve({ login: "octo", repo: "acme/widgets", files: ["docs/a.md", "docs/b.md", "README.md"], input, output, run })

  const ask = async (id: number, path: string) => {
    const pending = waitReply()
    input.write(JSON.stringify(readFile(id, path)) + "\n")
    return pending
  }

  // First read populates rootTree, docsTree, and blob1.
  assert.equal(payload(await ask(1, "docs/a.md")).content, "alpha\n")
  // Second read reuses cached rootTree and docsTree, only fetching blob2.
  assert.equal(payload(await ask(2, "docs/b.md")).content, "beta\n")
  // Third read reuses cached rootTree, docsTree, and blob1 (zero git/ calls).
  assert.equal(payload(await ask(3, "docs/a.md")).content, "alpha\n")

  // Switching signed-in user mid-session is refused BEFORE any cached Git object is served.
  currentUser = "intruder"
  const refused = await ask(4, "docs/a.md")
  assert.equal(refused.result.isError, true)
  assert.match(refused.result.content[0].text, /not the expected/)

  // Returning to the original token verifies it again before fetching the new tree and blob.
  currentUser = "Octo"
  currentTree = nextRootTree
  assert.equal(payload(await ask(5, "README.md")).content, "updated\n")

  input.end()
  await done
  assert.deepEqual(calls.map(args => args.at(-1)), [
    "user", "repos/acme/widgets/commits?per_page=1", treePath, docsPath, blob1,
    "repos/acme/widgets/commits?per_page=1", blob2,
    "repos/acme/widgets/commits?per_page=1",
    "user",
    "user", "repos/acme/widgets/commits?per_page=1", nextTreePath, blob3,
  ])
})

test("everyplace github accepts repeated --repo and --file and still rejects unrelated options", async () => {
  const output = new PassThrough()
  let text = ""
  output.on("data", (chunk) => (text += chunk))
  const input = new PassThrough()
  const done = main(["github", "--login", "octo", "--repo", "acme/widgets", "--repo", "acme/gadgets", "--file", "README.md", "--file", "docs/guide.md"], { input, output })
  input.end(JSON.stringify(rpc(1, "tools/list")) + "\n")
  await done
  const { tools } = JSON.parse(text).result
  assert.deepEqual(tools.at(-1).inputSchema.properties.path.enum, selected)
  assert.deepEqual(tools[1].inputSchema.properties.repo.enum, ["acme/widgets", "acme/gadgets"])
  await assert.rejects(main(["github", "--login", "octo", "--repo", "acme/widgets", "--file", "../x"], { input: new PassThrough().end(), output: new PassThrough() }), /everyplace github/)
  await assert.rejects(main(["github", "--login", "octo", "--repo", "acme/widgets", "--file", "a", "--name", "x"], { input: new PassThrough().end(), output: new PassThrough() }), /everyplace github/)
})

const pull = {
  number: 42, title: "Test change", state: "open", draft: true, body: SECRET, base: { repo: repoBody },
  head: { sha: rootTree, repo: { full_name: "fork/widgets" } }, user: { email: SECRET },
}
const listPath = "repos/acme/widgets/pulls?state=open&per_page=20&page="

test("open PRs use the pinned base repo even for forks and return only summaries", async () => {
  const bodies = { [listPath + 1]: [pull], [listPath + 2]: [] }
  const { calls, replies, text } = await session([call(1, "github_open_pulls"), call(2, "github_open_pulls", { page: 2 })], { bodies })
  const byId = [...replies].sort((a, b) => a.id - b.id)
  assert.deepEqual(payload(byId[0]), [{ number: 42, title: "Test change", state: "open", draft: true, url: "https://github.com/acme/widgets/pull/42" }])
  assert.deepEqual(payload(byId[1]), [])
  assert.deepEqual(calls.map(args => args.at(-1)).sort(), ["repos/acme/widgets", listPath + 1, listPath + 2, "user", "user"])
  assert.ok(!text.includes(SECRET) && !text.includes("fork/widgets"))
})

const pullPath = "repos/acme/widgets/pulls/42"
const checksPath = `repos/acme/widgets/commits/${rootTree}/check-runs?filter=latest&per_page=100`
const check = { url: "https://api.github.com/repos/acme/widgets/check-runs/1", head_sha: rootTree, status: "completed", conclusion: "success", output: { text: SECRET } }

test("PR checks are counted on the current head in the pinned base repo without logs or descriptions", async () => {
  const runs = [check, { ...check, conclusion: "failure" }, { ...check, conclusion: "skipped" }, { ...check, status: "queued", conclusion: null }]
  const bodies = { [pullPath]: { ...pull, state: "closed", draft: false, merged: true }, [checksPath]: { total_count: 4, check_runs: runs } }
  const { calls, replies, text } = await session([call(1, "github_pull", { number: 42 })], { bodies })
  assert.deepEqual(payload(replies[0]), {
    number: 42, title: "Test change", state: "merged", draft: false, url: "https://github.com/acme/widgets/pull/42", headSha: rootTree,
    checks: { total: 4, truncated: false, pending: 1, conclusions: { success: 1, failure: 1, skipped: 1 } },
    failed: [{ name: null, app: null, conclusion: "failure", title: null, summary: null, annotations: [] }],
  })
  assert.deepEqual(calls.map(args => args.at(-1)), ["user", pullPath, checksPath])
  for (const args of calls) assert.deepEqual(args.slice(0, 5), ["api", "--hostname", "github.com", "--method", "GET"])
  assert.ok(!text.includes(SECRET) && !text.includes("fork/widgets"))
})

test("a failed PR check carries its summary and annotations", async () => {
  const failed = {
    ...check, id: 7, name: "review", app: { name: "Reviewer" }, conclusion: "failure", html_url: "https://github.com/acme/widgets/runs/7",
    output: { title: "Failed", summary: "Network error; retrying the pass.", annotations_count: 1, text: SECRET },
  }
  const annotation = { path: "src/a.ts", start_line: 3, annotation_level: "failure", message: "Unused variable", raw_details: SECRET }
  const { replies, text } = await session([call(1, "github_pull", { number: 42 })], { bodies: {
    [pullPath]: pull, [checksPath]: { total_count: 2, check_runs: [check, failed] },
    "repos/acme/widgets/check-runs/7/annotations?per_page=20": [annotation],
  } })
  assert.deepEqual(payload(replies[0]).failed, [{
    name: "review", app: "Reviewer", conclusion: "failure", url: "https://github.com/acme/widgets/runs/7", title: "Failed", summary: "Network error; retrying the pass.",
    annotations: [{ path: "src/a.ts", line: 3, level: "failure", message: "Unused variable" }],
  }])
  assert.ok(!text.includes(SECRET))
  const partial = await session([call(1, "github_pull", { number: 42 })], { bodies: {
    [pullPath]: pull, [checksPath]: { total_count: 2, check_runs: [check, failed] },
  } })
  const result = payload(partial.replies[0])
  assert.equal(result.checks.total, 2)
  assert.equal(result.failed[0].summary, failed.output.summary)
  assert.equal(result.failed[0].annotations, null)
  assert.match(result.failed[0].annotationError, /could not read/)
  assert.ok(!partial.text.includes(SECRET))
})

test("partial check pages and missing checks cannot look like complete results", async () => {
  const bodies = { [pullPath]: pull, [checksPath]: { total_count: 101, check_runs: Array(100).fill(check) } }
  const { replies } = await session([call(1, "github_pull", { number: 42 })], { bodies })
  assert.deepEqual(payload(replies[0]).checks, { total: 101, truncated: true, pending: 0, conclusions: { success: 100 } })
  for (const bad of [undefined, { ...check, head_sha: docsTree }, { ...check, url: check.url.replace("acme", "other") }]) {
    const { replies, text } = await session([call(1, "github_pull", { number: 42 })], {
      bodies: { [pullPath]: pull, [checksPath]: bad && { total_count: 1, check_runs: [bad] } },
    })
    assert.equal(replies[0].result.isError, true)
    assert.ok(!text.includes(SECRET))
  }
})

test("PR tools reject other identities, repos, numbers, invalid heads and extra arguments", async () => {
  const requests = [call(1, "github_open_pulls"), call(2, "github_pull", { number: 42 })]
  const wrong = await session(requests, { user: "other" })
  assert.deepEqual(wrong.calls.map(args => args.at(-1)), ["user", "user"])
  assert.ok(wrong.replies.every(reply => reply.result.isError))
  const moved = { ...pull, base: { repo: { full_name: "other/widgets" } } }
  for (const bad of [moved, { ...pull, number: 43 }, { ...pull, head: { sha: "../other" } }]) {
    const { calls, replies } = await session(requests, { bodies: { [listPath + 1]: [moved], [pullPath]: bad } })
    assert.deepEqual(calls.map(args => args.at(-1)).sort(), [listPath + 1, pullPath, "user", "user"].sort())
    assert.ok(replies.every(reply => reply.result.isError))
  }
  const invalid = [0, -1, 0.1, "1", null, 2 ** 53].flatMap(n => [call(1, "github_open_pulls", { page: n }), call(2, "github_pull", { number: n })])
  invalid.push(call(3, "github_pull"), call(4, "github_pull", { number: 42, repo: "other/repo" }), call(5, "github_open_pulls", { head: "other" }))
  const { calls, replies } = await session(invalid)
  assert.ok(replies.every(reply => reply.error.code === -32602))
  assert.equal(calls.length, 0)
})

const apiRepo = "https://api.github.com/repos/acme/widgets"
const issue = {
  repository_url: apiRepo, number: 8, title: "Broken widget", state: "closed", state_reason: "completed", user: { login: "ana", email: SECRET }, labels: [{ name: "bug" }],
  comments: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/acme/widgets/issues/8", body: "It breaks",
}
const issueFields = {
  number: 8, title: "Broken widget", state: "closed", stateReason: "completed", author: "ana", labels: ["bug"],
  comments: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", url: "https://github.com/acme/widgets/issues/8",
}

test("open issues come from the configured repository without pull requests", async () => {
  const path = "search/issues?q=repo%3Aacme%2Fwidgets+is%3Aissue+is%3Aopen&sort=created&per_page=20&page=1"
  const list = (item: unknown) => session([call(1, "github_open_issues")], { bodies: { [path]: { total_count: 1, incomplete_results: false, items: [item] } } })
  const { replies, text } = await list({ ...issue, state: "open", state_reason: null })
  assert.deepEqual(payload(replies[0]), { total: 1, incomplete: false, issues: [{ ...issueFields, state: "open", stateReason: null }] })
  assert.ok(!text.includes(SECRET))
  assert.equal((await list({ ...issue, repository_url: "https://api.github.com/repos/other/widgets" })).replies[0].result.isError, true)
})

test("an issue comes with comments and linked pull requests, and only a count of references from other repositories", async () => {
  const at = "2026-01-02T00:00:00Z"
  const reference = (repo: string, title: string) => ({ event: "cross-referenced", actor: { login: "bo" }, created_at: at, source: { issue: {
    repository_url: `https://api.github.com/repos/${repo}`, number: 9, title, state: "closed", html_url: `https://github.com/${repo}/pull/9`, pull_request: { merged_at: at },
  } } })
  const events = [
    { event: "commented", actor: { login: "bo" }, created_at: at, body: "a".repeat(4001) }, { event: "labeled", actor: { login: "bo" }, created_at: at },
    reference("acme/gadgets", "Fix widget"), reference("acme/private", SECRET), { event: "closed", actor: { login: "ana" }, created_at: at },
  ]
  const path = "repos/acme/widgets/issues/8"
  const read = (page: number, bodies: Record<string, unknown>) => session([call(1, "github_issue", { number: 8, page })], { repo: ["acme/widgets", "acme/gadgets"], bodies })
  const { replies, text } = await read(1, { [path]: issue, [`${path}/timeline?per_page=30&page=1`]: events })
  assert.deepEqual(payload(replies[0]), {
    ...issueFields, body: "It breaks", hiddenReferences: 1, more: false,
    timeline: [
      { type: "comment", by: "bo", at, body: `${"a".repeat(4000)}\n[Cut at 4000 characters]` },
      { type: "pull", by: "bo", at, repo: "acme/gadgets", number: 9, title: "Fix widget", state: "merged", url: "https://github.com/acme/gadgets/pull/9" },
      { type: "closed", by: "ana", at },
    ],
  })
  assert.ok(!text.includes(SECRET) && !text.includes("acme/private"))
  const full = await read(2, { [path]: issue, [`${path}/timeline?per_page=30&page=2`]: Array(30).fill(events[1]) })
  assert.equal(payload(full.replies[0]).more, true)
  // GitHub also returns pull requests from the issues endpoint.
  const pull = await read(1, { [path]: { ...issue, pull_request: {}, body: SECRET }, [`${path}/timeline?per_page=30&page=1`]: [] })
  assert.equal(pull.replies[0].result.isError, true)
  assert.ok(!pull.text.includes(SECRET))
  assert.equal(pull.calls.length, 2)
  // GitHub answers with the new repository after an issue is transferred.
  const moved = await read(1, { [path]: { ...issue, repository_url: "https://api.github.com/repos/acme/private" } })
  assert.equal(moved.replies[0].result.isError, true)
  assert.equal(moved.calls.length, 2)
})

test("workflow runs and their jobs report times for each job and step", async () => {
  const run = {
    id: 5, url: `${apiRepo}/actions/runs/5`, name: "CI", event: "pull_request", head_branch: "fix", head_sha: rootTree, status: "completed", conclusion: "success", run_attempt: 1,
    created_at: "2026-01-01T00:00:00Z", run_started_at: "2026-01-01T00:00:01Z", updated_at: "2026-01-01T00:02:00Z", head_commit: { message: SECRET },
  }
  const job = {
    id: 6, url: `${apiRepo}/actions/jobs/6`, name: "test", status: "completed", conclusion: "success", started_at: "2026-01-01T00:00:10Z", completed_at: "2026-01-01T00:01:40Z", runner_name: SECRET,
    steps: [
      { name: "Install", conclusion: "success", started_at: "2026-01-01T00:00:10Z", completed_at: "2026-01-01T00:00:33Z" },
      { name: "Deploy", conclusion: "skipped", started_at: "2026-01-01T00:01:41Z", completed_at: "2026-01-01T00:01:40Z" },
      { name: "Report", conclusion: null, started_at: null, completed_at: null },
    ],
  }
  const runsPath = "repos/acme/widgets/actions/runs?event=pull_request&per_page=50&page=1"
  const jobsPath = "repos/acme/widgets/actions/runs/5/jobs?per_page=30&page=1"
  const requests = [call(1, "github_runs", { event: "pull_request" }), call(2, "github_run_jobs", { run: 5 })]
  const { replies, text } = await session(requests, { bodies: { [runsPath]: { total_count: 1, workflow_runs: [run] }, [jobsPath]: { total_count: 1, jobs: [job] } } })
  const byId = [...replies].sort((a, b) => a.id - b.id)
  assert.deepEqual(payload(byId[0]), { total: 1, runs: [{
    id: 5, workflow: "CI", event: "pull_request", branch: "fix", headSha: rootTree, status: "completed", conclusion: "success", attempt: 1,
    createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z", updatedAt: "2026-01-01T00:02:00Z",
  }] })
  assert.deepEqual(payload(byId[1]), { total: 1, jobs: [{
    id: 6, name: "test", status: "completed", conclusion: "success", startedAt: "2026-01-01T00:00:10Z", completedAt: "2026-01-01T00:01:40Z", seconds: 90,
    steps: [{ name: "Install", conclusion: "success", seconds: 23 }, { name: "Deploy", conclusion: "skipped", seconds: 0 }, { name: "Report", conclusion: null, seconds: null }],
  }] })
  assert.ok(!text.includes(SECRET))
  const invalid = await session([call(1, "github_runs", { event: "push&actor=x" }), call(2, "github_run_jobs"), call(3, "github_run_jobs", { run: "5/../6" })])
  assert.ok(invalid.replies.every(reply => reply.error.code === -32602))
  assert.equal(invalid.calls.length, 0)
})

test("title search uses a quoted phrase in the pinned repository and returns only PR summaries", async () => {
  const request = call(1, "github_search_pulls", { title: "Test change", page: 2 })
  const path = "search/issues?q=repo%3Aacme%2Fwidgets+is%3Apr+in%3Atitle+%22Test+change%22&per_page=20&page=2"
  const hit = { ...pull, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", draft: false, pull_request: { merged_at: "2026-01-01" } }
  const response = { total_count: 21, incomplete_results: false, items: [hit] }
  const { calls, replies, text } = await session([request], { bodies: { [path]: response } })
  assert.deepEqual(calls.map(args => args.at(-1)), ["user", path])
  assert.deepEqual(payload(replies[0]), {
    total: 21, incomplete: false,
    pulls: [{ number: 42, title: "Test change", state: "merged", draft: false, url: "https://github.com/acme/widgets/pull/42" }],
  })
  assert.ok(!text.includes(SECRET))
  for (const bad of [{ ...hit, repository_url: "https://api.github.com/repos/other/widgets" }, { ...hit, pull_request: null }]) {
    const { replies } = await session([request], { bodies: { [path]: { ...response, items: [bad] } } })
    assert.equal(replies[0].result.isError, true)
  }
  for (const limit of [{ incomplete_results: true }, { total_count: 1001 }]) {
    const { replies: partial } = await session([request], { bodies: { [path]: { ...response, ...limit } } })
    assert.equal(payload(partial[0]).incomplete, true)
  }
})

test("title search sends a full conventional PR title as one quoted phrase", async () => {
  const title = "feat(cli)!: read one github repository, preserve the user's setup"
  const path = "search/issues?q=repo%3Aacme%2Fwidgets+is%3Apr+in%3Atitle+%22feat%28cli%29%21%3A+read+one+github+repository%2C+preserve+the+user%27s+setup%22&per_page=20&page=1"
  const response = { total_count: 0, incomplete_results: false, items: [] }
  const { calls, replies } = await session([call(1, "github_search_pulls", { title })], { bodies: { [path]: response } })
  assert.deepEqual(calls.map(args => args.at(-1)), ["user", path, "repos/acme/widgets"])
  assert.deepEqual(payload(replies[0]), { total: 0, incomplete: false, pulls: [] })
})

test("title search rejects a mismatched account, unsafe phrases and extra fields", async () => {
  const search = (args: unknown) => call(1, "github_search_pulls", args)
  const wrong = await session([search({ title: "test" })], { user: "other" })
  assert.deepEqual(wrong.calls.map(args => args.at(-1)), ["user"])
  assert.equal(wrong.replies[0].result.isError, true)
  const bad = ["", " ", "repo:other/widgets", 'x" OR "y', "a\\b", "a\nb", "a\n", "a".repeat(101), 1].map(title => search({ title }))
  bad.push(search({}), search({ title: "hi", page: 51 }), search({ title: "hi", repo: "other/widgets" }))
  const { calls, replies } = await session(bad)
  assert.ok(replies.every(reply => reply.error.code === -32602))
  assert.equal(calls.length, 0)
})

test("serveGithub runs up to 4 read-only tool calls concurrently and asks GitHub for the account once per token", async () => {
  let inFlight = 0
  let maxInFlight = 0
  let userChecks = 0
  const gates: (() => void)[] = []
  const run = async (args: string[]) => {
    const path = args.at(-1)!
    if (path === "user") {
      userChecks++
      return JSON.stringify({ login: "Octo" })
    }
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise<void>(resolve => { gates.push(resolve) })
    inFlight--
    return JSON.stringify(repoBody)
  }
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => { text += chunk })
  const done = serveGithub({ login: "octo", repo: "acme/widgets", input, output, run })
  for (let id = 1; id <= 6; id++) input.write(JSON.stringify(call(id, "github_repo")) + "\n")
  input.end()
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  await settle()
  assert.equal(maxInFlight, 4)
  assert.equal(gates.length, 4)
  gates.shift()!()
  await settle()
  assert.equal(gates.length, 4)
  assert.equal(maxInFlight, 4)
  while (gates.length) {
    gates.shift()!()
    await settle()
  }
  await done
  const replies = text.split("\n").filter(Boolean).map(line => JSON.parse(line))
  assert.equal(replies.length, 6)
  assert.ok(userChecks >= 1 && userChecks <= 4, "only the first calls, which start together, can ask")
  assert.deepEqual(replies.map(r => r.id).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6])
})

test("concurrent cold github_read_file calls deduplicate gitObject tree fetches and recover after errors", async () => {
  const treePath = gitPath("trees", rootTree)
  const docsPath = gitPath("trees", docsTree)
  const files = ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md"]
  const bodies: Record<string, unknown> = {
    [treePath]: treeBody(rootTree, [entry("docs", docsTree, "040000", "tree")]),
    [docsPath]: treeBody(docsTree, [
      entry("a.md", fileSha(1)), entry("b.md", fileSha(2)), entry("c.md", fileSha(3)), entry("d.md", fileSha(4)),
    ]),
    [gitPath("blobs", fileSha(1))]: blobBody(fileSha(1), "a"),
    [gitPath("blobs", fileSha(2))]: blobBody(fileSha(2), "b"),
    [gitPath("blobs", fileSha(3))]: blobBody(fileSha(3), "c"),
    [gitPath("blobs", fileSha(4))]: blobBody(fileSha(4), "d"),
  }
  let failRootOnce = true
  const counts = new Map<string, number>()
  const run = async (args: string[]) => {
    const path = args.at(-1)!
    counts.set(path, (counts.get(path) ?? 0) + 1)
    if (path === "user") return JSON.stringify({ login: "Octo" })
    if (path === "repos/acme/widgets/commits?per_page=1") return JSON.stringify(commitBody)
    await new Promise(resolve => setTimeout(resolve, 15))
    if (path === treePath && failRootOnce) {
      failRootOnce = false
      throw new Error("transient gh failure")
    }
    return JSON.stringify(bodies[path])
  }
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => { text += chunk })
  const done = serveGithub({ login: "octo", repo: "acme/widgets", files, input, output, run })

  // Bad condition: 2 concurrent cold reads hit a failing gitObject; both fail without poisoning inflight.
  input.write(JSON.stringify(readFile(1, "docs/a.md")) + "\n")
  input.write(JSON.stringify(readFile(2, "docs/b.md")) + "\n")
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(counts.get(treePath), 1)

  // Retry wave: 4 concurrent cold reads deduplicate rootTree and docsTree to 1 fetch each.
  for (let i = 0; i < files.length; i++) input.write(JSON.stringify(readFile(10 + i, files[i])) + "\n")
  input.end()
  await done

  const replies = text.split("\n").filter(Boolean).map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  assert.equal(replies.length, 6)
  assert.equal(replies[0].result.isError, true)
  assert.equal(replies[1].result.isError, true)
  assert.deepEqual(replies.slice(2).map(r => payload(r).content), ["a", "b", "c", "d"])
  assert.ok(counts.get("user")! <= 2)
  assert.equal(counts.get(treePath), 2, "1 failed cold wave + 1 deduplicated retry wave")
  assert.equal(counts.get(docsPath), 1, "4 concurrent reads share 1 docsTree fetch")
})

test("checkPublishPaths batches directory fetches by depth while preserving exact collision order", async () => {
  const shaOf = (ch: string) => ch.repeat(40)
  const trees: Record<string, { path: string, type: string, sha: string }[]> = {
    [shaOf("0")]: [{ path: "skills", type: "tree", sha: shaOf("1") }],
    [shaOf("1")]: [{ path: "review", type: "tree", sha: shaOf("2") }],
    [shaOf("2")]: [
      { path: "a", type: "tree", sha: shaOf("a") },
      { path: "b", type: "tree", sha: shaOf("b") },
      { path: "c", type: "tree", sha: shaOf("c") },
      { path: "d", type: "tree", sha: shaOf("d") },
      { path: "e", type: "tree", sha: shaOf("e") },
    ],
    [shaOf("a")]: [{ path: "file.md", type: "blob", sha: shaOf("9") }],
    [shaOf("b")]: [{ path: "file.md", type: "blob", sha: shaOf("9") }],
    [shaOf("c")]: [{ path: "file.md", type: "blob", sha: shaOf("9") }],
    [shaOf("e")]: [],
    [shaOf("d")]: [{ path: "file.md", type: "blob", sha: shaOf("9") }],
  }
  let inFlight = 0
  let maxInFlight = 0
  const fetched: string[] = []
  const directory = async (sha: string) => {
    fetched.push(sha)
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 15))
    inFlight--
    return trees[sha]
  }
  await checkPublishPaths(
    ["skills/review/a/file.md", "skills/review/b/file.md", "skills/review/c/file.md", "skills/review/d/file.md", "skills/review/e/file.md"],
    shaOf("0"),
    directory,
  )
  assert.equal(maxInFlight, 4, "only four sibling directories fetch concurrently")
  assert.equal(fetched.length, 8, "each unique directory sha fetched once")

  // Collision order: earlier path colliding at depth 4 wins over later path colliding at depth 2.
  const collisionTrees: Record<string, { path: string, type: string, sha: string }[]> = {
    [shaOf("0")]: [{ path: "skills", type: "tree", sha: shaOf("1") }],
    [shaOf("1")]: [
      { path: "deep", type: "tree", sha: shaOf("2") },
      { path: "shallow.md", type: "tree", sha: shaOf("8") },
    ],
    [shaOf("2")]: [{ path: "sub", type: "tree", sha: shaOf("3") }],
    [shaOf("3")]: [{ path: "leaf.md", type: "tree", sha: shaOf("4") }],
  }
  const readCollision = async (sha: string) => collisionTrees[sha]
  await assert.rejects(
    checkPublishPaths(["skills/deep/sub/leaf.md", "skills/shallow.md"], shaOf("0"), readCollision),
    /GitHub path collision at skills\/deep\/sub\/leaf\.md\./,
  )

  // When earlier path does not collide, later path's depth-2 collision is still reported.
  collisionTrees[shaOf("3")] = [{ path: "leaf.md", type: "blob", sha: shaOf("4") }]
  await assert.rejects(
    checkPublishPaths(["skills/deep/sub/leaf.md", "skills/shallow.md"], shaOf("0"), readCollision),
    /GitHub path collision at skills\/shallow\.md\./,
  )
})
