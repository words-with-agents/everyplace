import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setImmediate } from "node:timers/promises"
// @ts-expect-error plain JavaScript package
import { apply, detach, restoreAdopted } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { serveGithub } from "../cli/src/github.mjs"
// @ts-expect-error plain JavaScript package
import { historyMethods } from "../cli/src/link-history.mjs"
// @ts-expect-error plain JavaScript package
import { openHistory, readHistory, recordReport } from "../cli/src/teleproxy-history.mjs"

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("daily pages match the full range across gaps and cursors partway through a day", t => {
  const data = folder(t)
  const db = openHistory(data)
  t.after(() => db.close())
  const day = 86_400_000
  const start = Date.UTC(2026, 9, 1)
  const accounts = ["a", "b", "c", "d"].map(name => ({ id: name.repeat(32), name, provider: "codex", state: "ready", credits: 1 }))
  for (const offset of [-100, 0, 1, 21, 22, 38]) {
    for (const hour of [3, 17]) {
      const rows = accounts.slice(offset === 21 ? 2 : 0).map(a => ({ ...a, session: { left: hour } }))
      recordReport(db, rows, { now: start + offset * day + hour * 3_600_000 })
    }
  }
  const read = historyMethods({ where: { data, config: join(data, "config.json") } })["history.read"].run
  for (const after of [-1, start + day / 2]) {
    const query = { resolution: "day", after, to: start + 38 * day + day / 2 }
    const all = readHistory(db, query)
    assert.equal(all.length, after === -1 ? 22 : 14)
    const sizes = [1, 5, 2, 4]
    let cursor = {}
    for (let i = 0, offset = 0; offset < all.length; i++) {
      const limit = sizes[i % sizes.length]!
      const page = read({ reader: "teleproxy.history", ...query, ...cursor, limit })
      assert.deepEqual(page.rows, all.slice(offset, offset + limit))
      offset += page.rows.length
      const last = all[offset - 1]
      assert.deepEqual(page.nextCursor, offset < all.length ? { after: last.at, afterAccount: last.account } : undefined)
      cursor = page.nextCursor
    }
  }
})

const repo = "acme/widgets"
async function github(names: string[], run: (args: string[]) => Promise<string>, configured = repo) {
  const input = Readable.from(names.map((name, id) => JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: name === "github_pull" ? { number: 1 } : { repo } },
  }) + "\n"))
  const output = new PassThrough()
  let raw = ""
  output.on("data", chunk => { raw += chunk })
  await serveGithub({ login: "octo", repo: configured, input, output, run: async (args: string[]) => (args[0] === "auth" ? "token-octo" : run(args)) })
  const replies = raw.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(replies.length, names.length)
  return replies.sort((a, b) => a.id - b.id).map(reply => reply.result.content[0].text)
}

for (const configured of [repo, "acme/*"]) test(`overlapping quota probes share each resource and retry after a failed probe for ${configured}`, async () => {
  let logins = 0
  const probes = { core: 0, search: 0 }
  const replies = await github(["github_repo", "github_repo", "github_open_issues", "github_open_issues", "github_repo"], async args => {
    if (args.at(-1) === "user") {
      logins++
      return JSON.stringify({ login: "octo" })
    }
    if (args.at(-1) !== "rate_limit") throw Object.assign(new Error(), { stderr: "API rate limit exceeded (HTTP 403)" })
    const resource = args.at(-2)!.includes(".search") ? "search" : "core"
    const attempt = ++probes[resource]
    await setImmediate()
    if (resource === "core" && attempt === 1) throw new Error("offline")
    return JSON.stringify({ remaining: 0, reset: 3600 })
  }, configured)
  assert.ok(logins >= 1 && logins <= 4)
  assert.deepEqual(probes, { core: 2, search: 1 })
  assert.equal(replies[0], replies[1])
  assert.equal(replies[2], replies[3])
  assert.match(replies[0], /REST quota .*limited for a few minutes/)
  assert.match(replies[2], /search quota .*01:00 UTC/)
  assert.match(replies[4], /REST quota .*01:00 UTC/)
})

test("the gh filter drops verbose passing and pending output without changing the pull reply", async t => {
  if (spawnSync("jq", ["--version"]).error) return t.skip("jq is unavailable")
  const sha = "a".repeat(40)
  const checks = ["success", "neutral", "skipped", null, "failure"].map((conclusion, id) => ({
    id, name: "test", app: { name: "Actions" }, status: conclusion ? "completed" : "queued", conclusion,
    head_sha: sha, url: `https://api.github.com/repos/${repo}/check-runs/${id}`, html_url: `https://github.com/${repo}/runs/${id}`,
    output: { title: "Test", summary: "x".repeat(4000), annotations_count: 0 },
  }))
  const full = JSON.stringify({ total_count: checks.length, check_runs: checks })
  let filter = ""
  const pull = (body: string) => github(["github_pull"], async args => {
    if (args.at(-1) === "user") return JSON.stringify({ login: "octo" })
    if (args.at(-1)!.includes("/pulls/")) return JSON.stringify({ number: 1, state: "open", base: { repo: { full_name: repo } }, head: { sha } })
    filter = args.at(-2)!
    return body
  })
  const expected = await pull(full)
  const projected = execFileSync("jq", ["-c", filter], { input: full, encoding: "utf8" })
  const rows = JSON.parse(projected).check_runs
  assert.deepEqual(rows.slice(0, 4), checks.slice(0, 4).map(({ url, head_sha, status, conclusion }) => ({ url, head_sha, status, conclusion })))
  assert.deepEqual(rows[4], checks[4])
  assert.deepEqual(await pull(projected), expected)
})

test("one adoption record covers every link before a crash midway through replacement", t => {
  const home = folder(t)
  const store = join(home, "store")
  const adoptedFile = join(home, "adopted.json")
  const skills = join(home, ".claude/skills")
  mkdirSync(skills, { recursive: true })
  const items = ["a", "b", "c"].map(name => ({ id: name, name, kind: "skill", body: name, source: "", version: 1, updatedAt: 0 }))
  const links = items.map(({ name }) => [join(skills, name), "../../source/" + name] as const)
  for (const [link, old] of links) symlinkSync(old, link)
  const rename = fs.renameSync
  let records = 0
  let swaps = 0
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === adoptedFile) records++
    if (links.some(([link]) => link === to)) {
      assert.deepEqual(JSON.parse(readFileSync(adoptedFile, "utf8")), Object.fromEntries(links))
      if (++swaps === 2) throw new Error("interrupted")
    }
    rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => apply({ items, home, store, adoptedFile, adopt: [join(home, "source")] }), /interrupted/)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(records, 1)
  assert.equal(readlinkSync(join(skills, "a")), join(store, "skills/a"))
  detach(store)
  restoreAdopted(adoptedFile, () => {})
  for (const [link, old] of links) assert.equal(readlinkSync(link), old)
})

test("adoption and unpair handle two agents sharing one skills directory", t => {
  const home = folder(t)
  const store = join(home, "store")
  const adoptedFile = join(home, "adopted.json")
  const link = join(home, ".claude/skills/a")
  mkdirSync(join(home, ".claude/skills"), { recursive: true })
  symlinkSync(".claude", join(home, ".agents"), "dir")
  symlinkSync("../../source/a", link)
  const items = [{ id: "a", name: "a", kind: "skill", body: "a", source: "", version: 1, updatedAt: 0 }]
  apply({ items, home, store, adoptedFile, adopt: [join(home, "source")] })
  assert.equal(readlinkSync(link), join(store, "skills/a"))
  detach(store)
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readlinkSync(link), "../../source/a")
})
