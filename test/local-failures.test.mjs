import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { readSelection } from "../cli/src/accounts.mjs"
import { publishGithubSkill } from "../cli/src/github.mjs"
import { main, paths } from "../cli/src/main.mjs"
import { shareQuotas } from "../cli/src/teleproxy.mjs"

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "local-failures-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const permissionTest = { skip: process.platform === "win32" || process.getuid?.() === 0 }

test("an account pick that cannot be read is an error, not automatic", permissionTest, t => {
  const pool = folder(t)
  assert.deepEqual(readSelection(pool), {})
  const file = join(pool, "selection.json")
  writeFileSync(file, JSON.stringify({ claude: "max-1" }), { mode: 0 })
  assert.throws(() => readSelection(pool), /^Error: Could not read the account choice in .*selection\.json\. Check the file's permissions, then retry\.$/)
  chmodSync(file, 0o600)
  assert.deepEqual(readSelection(pool), { claude: "max-1" })
})

test("stripe-access tells a missing bindings file from one that is not JSON", async t => {
  const dir = folder(t)
  const env = { EVERYPLACE_TEST_HOME: dir, EVERYPLACE_HOME: join(dir, "data"), PATH: "" }
  const file = join(dir, "bindings.json")
  const read = async () => {
    const lines = []
    assert.equal(await main(["stripe-access", file], { env, log: line => lines.push(line) }), 1)
    return JSON.parse(lines.join("\n"))[0].reason
  }
  assert.equal(await read(), "The bindings file could not be read.")
  writeFileSync(file, "{")
  assert.equal(await read(), "The bindings file is not JSON.")
})

test("status says that it cannot open a skills folder", permissionTest, async t => {
  const dir = folder(t)
  const env = { EVERYPLACE_TEST_HOME: dir, EVERYPLACE_HOME: join(dir, "data"), PATH: "" }
  const { config, data } = paths(env)
  mkdirSync(data)
  writeFileSync(config, JSON.stringify({ server: "http://127.0.0.1:9", token: "m".repeat(40), workspaceId: "w", workspaceName: "Test", machineId: "m" }))
  mkdirSync(join(dir, ".claude/skills"), { recursive: true })
  chmodSync(join(dir, ".claude/skills"), 0)
  const lines = []
  await main(["status"], { env, log: line => lines.push(line) })
  chmodSync(join(dir, ".claude/skills"), 0o755)
  assert.ok(lines.includes("Claude skills: unknown, no permission to open the folder (~/.claude/skills)"), lines.join("\n"))
})

for (const [name, again] of [["the limits changed", 0], ["the account can't be read", 429]])
  test(`a reset that was never sent because ${name} is not reported as unconfirmed`, async t => {
    const timers = (await import("node:timers/promises")).default
    t.mock.method(timers, "setTimeout", async () => {})
    const dir = folder(t)
    const reset_at = Math.floor(Date.now() / 1000) + 90_000
    const file = { id: "codex", auth_index: "1", provider: "codex", id_token: { chatgpt_account_id: "acct" } }
    let claimed = false
    const urls = []
    const pool = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) body += chunk
      if (req.url === "/auth-files") return res.end(JSON.stringify({ files: [file] }))
      const { operation: url } = JSON.parse(body)
      urls.push(url)
      const reply = url === "usage"
        ? { plan_type: "plus", rate_limit_reset_credits: { available_count: 1, applicable_available_count: 1 }, rate_limit: { primary_window: { used_percent: claimed ? again : 100, limit_window_seconds: 604800, reset_at } } }
        : { credits: [{ id: "c", reset_type: "codex_rate_limits", status: "available", is_supported_by_plan: true, expires_at: reset_at }] }
      res.end(JSON.stringify(claimed && again ? { status_code: again, body: "{}" } : { status_code: 200, body: JSON.stringify(reply) }))
    })
    pool.listen(join(dir, "control.sock"))
    await once(pool, "listening")
    t.after(() => { pool.closeAllConnections(); pool.close() })
    let account
    const finished = []
    const error = await shareQuotas({ poolDir: dir, config: { token: "k" }, data: dir, watch: true, allowResets: true, log() {}, post: async (_server, _path, body) => {
      if (body.action === "report") { account = body.accounts[0]; return {} }
      if (body.action === "claim") { claimed = true; return { reset: { id: "r1", account: account.id } } }
      finished.push(body)
      return {}
    } }).catch(error => error)
    assert.equal(account.eligible, true)
    assert.ok(!urls.some(url => url.endsWith("consume")), "nothing was sent")
    assert.deepEqual(finished, [{ action: "finish", request: "r1", report: null, outcome: "not_applied" }])
    assert.match(error.message, /^Reset not sent\./)
  })

for (const [name, remote, right] of [["nobody approved", `if (url.pathname === "/api/device/pair") return Response.json({ message: "Nobody approved this computer in time. Run everyplace pair again." }, { status: 410 })`, /Nobody approved desk in time/],
  ["the approval was denied", `if (url.pathname === "/api/device/pair") return Response.json({ message: "This computer was not approved." }, { status: 403 })`, /desk was not approved/],
  ["paired, then the first sync failed", `if (url.pathname === "/api/device/pair") return Response.json({ token: "peer-token", skillsOnly: true, workspaceName: "Personal", workspaceId: "w", machineId: "m" })
      return Response.json({ message: "Server error" }, { status: 500 })`, /Paired desk, but its first sync failed/]])
  test(`pairing over Tailscale names the cause: ${name}`, async t => {
    const cwd = folder(t)
    const cli = new URL("../cli/bin/everyplace.mjs", import.meta.url).href
    writeFileSync(join(cwd, "tailscale.mjs"), `console.log(${JSON.stringify(JSON.stringify({ Peer: { desk: { ID: "desk", DNSName: "desk.example.ts.net.", TailscaleIPs: ["100.64.0.2"], Online: true } } }))})`)
    writeFileSync(join(cwd, "ssh.mjs"), `
      process.env.EVERYPLACE_HOME = "remote"
      globalThis.fetch = async url => { ${remote} }
      process.argv = [process.execPath, "everyplace", ...process.argv.at(-1).split(" everyplace ")[1].split(" ")]
      await import(${JSON.stringify(cli)})`)
    writeFileSync(join(cwd, "local.mjs"), `
      globalThis.fetch = async () => Response.json({ device_code: "device-secret-1", user_code: "ABCD2345", verification_uri_complete: "https://everyplace.dev/device?user_code=ABCD2345", expires_in: 600, interval: 1 })
      await import(${JSON.stringify(cli)})`)
    const child = spawn(process.execPath, ["local.mjs", "pair", "--tailscale", "--skills-only"], { cwd, env: { PATH: "", npm_command: "exec", EVERYPLACE_HOME: join(cwd, "local"), EVERYPLACE_TEST_HOME: cwd, EVERYPLACE_TAILSCALE: join(cwd, "tailscale.mjs"), EVERYPLACE_SSH: join(cwd, "ssh.mjs") }, stdio: ["pipe", "pipe", "pipe"], timeout: 12_000 })
    let text = ""
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { text += chunk })
    child.stdin.end("1\n")
    await once(child, "close")
    assert.match(text, right)
    if (name !== "paired, then the first sync failed") assert.match(text, /Run npx .* everyplace pair --tailscale --skills-only again/)
  })

for (const [said, reason] of [["gh: Server Error (HTTP 502)", /did not confirm .*\(HTTP 502\)/], ["error connecting to api.github.com", /did not confirm .*\(no answer\)/],
  ["gh: Too Many Requests (HTTP 429)", /rate limit/], ["gh: You have exceeded a secondary rate limit (HTTP 403)", /rate limit/], ["gh: Resource not accessible by integration (HTTP 403)", /Check your access and the branch rules/]])
  test(`publishing to GitHub names the cause: ${said}`, async t => {
    const home = folder(t)
    writeFileSync(join(home, "gh"), `#!${process.execPath}
const path = process.argv.at(-1)
if (process.argv.includes("--input")) { console.error(${JSON.stringify(said)}); process.exit(1) }
const commits = [{ sha: "a".repeat(40), html_url: "https://github.com/acme/tools/commit/abc", commit: { tree: { sha: "b".repeat(40) } } }]
console.log(JSON.stringify({ user: { login: "octo" }, "repos/acme/tools": { full_name: "acme/tools", default_branch: "stable" }, "repos/acme/tools/commits?per_page=1": commits, "repos/acme/tools/commits?per_page=1&sha=stable": commits,
  ["repos/acme/tools/git/trees/" + "b".repeat(40)]: { sha: "b".repeat(40), tree: [], truncated: false, url: "https://api.github.com/repos/acme/tools/git/trees/" + "b".repeat(40) } }[path]))
`, { mode: 0o755 })
    const before = process.env.PATH
    process.env.PATH = home + delimiter + before
    t.after(() => { process.env.PATH = before })
    const error = await publishGithubSkill({ name: "review", body: "x", files: {} }, { login: "octo", github: "acme/tools", yes: true }).catch(error => error)
    assert.match(error.message, reason)
  })
