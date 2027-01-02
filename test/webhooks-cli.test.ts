import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { eq } from "drizzle-orm"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { listActions } from "../cli/src/actions.mjs"
// @ts-expect-error plain JavaScript package
import { main, paths, syncOnce } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { buildPrompt, execute, plan, runners, signedInRunners, setWebhooks, settled, takeWebhooks } from "../cli/src/webhooks.mjs"
import { everyplaceMachines, webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { createTask, TaskBody } from "../server/utils/tasks.ts"
import { createWebhook, receiveWebhook, WebhookBody } from "../server/utils/webhooks.ts"
import { deviceServer, privateWorkspaces, testDb } from "./helpers.ts"

const base = { name: "Pull requests", prompt: "Review the pull request.", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "everyplace" }
const hostile = '"; touch pwned; echo $(id) --provider evil'

/** Fake agents that record what they were given, so nothing real is ever started. */
function fakeBinaries(root: string, names: string[], behavior: Record<string, string> = {}) {
  const bin = join(root, "bin")
  mkdirSync(bin, { recursive: true })
  const scripts: Record<string, string> = {
    t3: 'echo "Thread thr_1" >&2; echo "the reply"',
    claude: 'echo \'{"is_error":false,"result":"ok"}\'',
    codex: 'echo \'{"type":"thread.started","thread_id":"cx_1"}\'; echo \'{"type":"turn.completed"}\'',
  }
  for (const name of names) {
    const file = join(bin, name)
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/${name}.args"\npwd > "${root}/${name}.cwd"\nprintf '%s\\n' "$WHOACTED_ACTOR" > "${root}/${name}.actor"\ncat > "${root}/${name}.stdin"\n${behavior[name] ?? scripts[name]}\n`)
    chmodSync(file, 0o755)
  }
  return bin
}

async function setup(t: TestContext, names: string[], behavior: Record<string, string> = {}) {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const server = await deviceServer(db)
  const root = mkdtempSync(join(tmpdir(), "everyplace-hooks-"))
  t.after(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const env = { EVERYPLACE_TEST_HOME: root, EVERYPLACE_HOME: join(root, "data"), PATH: `${fakeBinaries(root, names, behavior)}:/usr/bin:/bin` }
  const where = paths(env)
  const logs: string[] = []
  const log = (line: string) => logs.push(line)
  server.approve("owner", ws!.id)
  assert.equal(await main(["pair", "--server", server.url], { env, log }), 0)
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  const send = async (extra: Record<string, unknown> = {}, body: unknown = { title: "Add webhooks", note: hostile }) => {
    const made = await createWebhook(db, "owner", v.parse(WebhookBody, { ...base, id: ws!.id, fields: { title: "body.title", note: "body.note" }, ...extra }))
    const [, , , id, token] = new URL(made.url).pathname.split("/")
    await receiveWebhook(db, { id: id!, token: token! }, new Request("https://example.org/api/hooks/x", { method: "POST", body: JSON.stringify(body) }))
    return made.id
  }
  const poll = async (post = realPost(server.url)) => {
    await syncOnce({ config, where, since: -1, applied: -1, log, env, hooks: (agents: Record<string, boolean>) => takeWebhooks({ agents, post, config, where, env, log }) })
    await settled()
  }
  const delivery = async () => (await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.outcome, "accepted")))[0]!
  const read = (file: string) => readFileSync(join(root, file), "utf8")
  return { db, root, env, where, config, approve: server.approve, logs, send, poll, delivery, read, ws: ws! }
}

const realPost = (server: string) => async (_server: string, path: string, body: { action: string }, token: string) => {
  const res = await fetch(new URL(path, server), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  return res.json()
}

test("a computer that turned webhooks on starts a T3 thread, with the request as data on stdin and never in arguments", async (t) => {
  const s = await setup(t, ["t3"])
  await s.send({ options: { effort: "high" }, worktreeBase: "main" })
  assert.equal(await main(["webhooks", "enable"], { env: s.env, log: s.logs.push.bind(s.logs) }), 0)
  await s.poll()

  assert.deepEqual(s.read("t3.args").trim().split("\n"), [
    "thread", "start", "everyplace", "-", "--provider", "claudeAgent", "--model", "claude-sonnet-5-5",
    "--option", "effort=high", "--worktree", "main", "--title", "Webhook: Pull requests", "--wait",
  ])
  const stdin = s.read("t3.stdin")
  assert.ok(stdin.startsWith("Review the pull request.\n"))
  assert.match(stdin, /<<<webhook-data-[0-9a-f]{24}\n.*Add webhooks.*\nwebhook-data-[0-9a-f]{24}>>>/s)
  assert.match(stdin, /untrusted data/)
  assert.ok(stdin.includes(hostile.replaceAll('"', '\\"')), "values arrive inside the data block")
  assert.ok(!existsSync(join(s.root, "pwned")))
  assert.equal(s.read("t3.actor"), "kind=service; origin=webhook\n")

  const row = await s.delivery()
  assert.deepEqual([row.state, row.runner, row.sessionId, row.payload], ["finished", "t3", "thr_1", null])
  const [action] = listActions(s.where.data, { kind: "webhook_run" })
  assert.deepEqual([action.actor, action.subjectKind, action.outcome, action.detail.session], ["webhook", "webhook", "ok", "thr_1"])
})

test("a due scheduled task runs its prompt alone and is logged as a task run", async (t) => {
  const s = await setup(t, ["t3"])
  const task = await createTask(s.db, "owner", v.parse(TaskBody, { ...base, id: s.ws.id, name: "Nightly", schedule: { every: "day", timeZone: "UTC" } }))
  await s.db.update(webhooks).set({ nextRunAt: Date.now() - 60_000 }).where(eq(webhooks.id, task.id))
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()

  assert.ok(s.read("t3.args").includes("Task: Nightly\n"))
  assert.equal(s.read("t3.stdin"), "Review the pull request.\n")
  assert.equal(s.read("t3.actor"), "kind=service; origin=task\n")
  assert.equal((await s.delivery()).state, "finished")
  const [action] = listActions(s.where.data, { kind: "task_run" })
  assert.deepEqual([action.actor, action.subject, action.outcome], ["schedule", task.id, "ok"])
})

test("nothing runs until the computer opts in, and the delivery waits", async (t) => {
  const s = await setup(t, ["t3"])
  await s.send()
  await s.poll()
  assert.equal(existsSync(join(s.root, "t3.args")), false)
  assert.equal((await s.delivery()).state, "queued")
  assert.equal(await main(["webhooks", "status"], { env: s.env, log: s.logs.push.bind(s.logs) }), 0)
  assert.ok(s.logs.includes("Webhooks on this computer: off"))
})

test("without T3, a missing project with the longest path the server saves still ends the run", async (t) => {
  const s = await setup(t, ["claude"])
  await s.send({ project: "/" + "p".repeat(499) })
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  const row = await s.delivery()
  assert.equal(row.state, "failed")
  assert.match(row.detail!, /^Without T3, the project must be a folder on this computer\. \/ppp/)
})

test("without T3, Claude runs in the project folder with a session id that is recorded", async (t) => {
  const s = await setup(t, ["claude"])
  const project = join(s.root, "project")
  mkdirSync(project)
  await s.send({ project })
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  const args = s.read("claude.args").trim().split("\n")
  assert.deepEqual([args[0], args[1], ...args.slice(3, 7)], ["-p", "--session-id", "--output-format", "json", "--model", "claude-sonnet-5-5"])
  assert.match(args[2]!, /^[0-9a-f-]{36}$/)
  assert.ok(s.read("claude.cwd").trim().endsWith("project"))
  assert.ok(s.read("claude.stdin").includes("Add webhooks"))
  const row = await s.delivery()
  assert.deepEqual([row.state, row.runner, row.sessionId], ["finished", "claude", args[2]])
})

test("without T3, Codex reports the thread id it prints", async (t) => {
  const s = await setup(t, ["codex"])
  const project = join(s.root, "project")
  mkdirSync(project)
  await s.send({ provider: "codex", model: "gpt-6.3-astra", project })
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  assert.deepEqual(s.read("codex.args").trim().split("\n"), ["exec", "--json", "--model", "gpt-6.3-astra", "-"])
  const row = await s.delivery()
  assert.deepEqual([row.state, row.runner, row.sessionId], ["finished", "codex", "cx_1"])
})

test("a run that fails says why, and a request this computer cannot honor is refused instead of changed", async (t) => {
  const s = await setup(t, ["claude"], { claude: '[ "$1" = auth ] && exit 0; echo "Out of credits." >&2; exit 1' })
  const project = join(s.root, "project")
  mkdirSync(project)
  await s.send({ project })
  await s.send({ project, name: "Needs T3", options: { effort: "high" } }, { title: "second" })
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  const rows = await s.db.select().from(webhookDeliveries).orderBy(webhookDeliveries.at)
  assert.deepEqual(rows.map(r => [r.state, r.detail]), [
    ["failed", "Out of credits."],
    ["queued", null],
  ])
  assert.deepEqual(listActions(s.where.data, { kind: "webhook_run" }).map((a: { outcome: string }) => a.outcome).sort(), ["failed"])
})

const open = { provider: undefined, model: undefined, project: undefined }

test("with only a name and a prompt, the run goes to the first agent that is signed in, in a folder of its own", async (t) => {
  const signedOut = 'if [ "$1" = auth ]; then echo \'{"loggedIn": false}\'; exit 1; fi; echo started >> "$0.started"'
  const s = await setup(t, ["claude", "codex"], { claude: signedOut })
  await s.send(open)
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  // Codex refuses a folder without Git unless it is told to go on.
  assert.deepEqual(s.read("codex.args").trim().split("\n"), ["exec", "--json", "--skip-git-repo-check", "-"])
  assert.ok(s.read("codex.cwd").trim().endsWith("/data/tasks"))
  assert.equal(existsSync(join(s.root, "bin/claude.started")), false)
  const row = await s.delivery()
  assert.deepEqual([row.state, row.runner], ["finished", "codex"])
  const [machine] = await s.db.select({ setup: everyplaceMachines.setup }).from(everyplaceMachines)
  assert.deepEqual(machine!.setup!.runs, { on: true, agents: { claude: false, codex: true } })
})

test("with T3 and no project, the thread starts in Everyplace's own T3 project with T3's default model", async (t) => {
  const s = await setup(t, ["t3"], { t3: 'printf "%s " "$@" >> "$0.calls"; echo >> "$0.calls"; [ "$1" = project ] && { echo "ProjectAlreadyExistsError" >&2; exit 1; }; echo "Thread thr_1" >&2' })
  await s.send(open)
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  const folder = join(s.where.data, "tasks")
  assert.deepEqual(s.read("bin/t3.calls").trimEnd().split("\n").map(line => line.trim()), [
    `project add ${folder} --title Everyplace`,
    `thread start ${folder} - --title Webhook: Pull requests --wait`,
  ])
  assert.equal((await s.delivery()).state, "finished")
})

test("a worktree without a project is refused, and a computer nobody signed in on leaves the run waiting", async (t) => {
  const s = await setup(t, ["claude"], { claude: 'echo \'{"loggedIn": false}\'; exit 1' })
  await s.send(open)
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  await s.poll()
  assert.equal((await s.delivery()).state, "queued")
  assert.match(plan({ worktreeBase: "main", ownFolder: true, options: {} }, { t3: true }).error, /needs a project/)
})

test("a computer that keeps runs off starts no agent to report about it", async (t) => {
  const s = await setup(t, ["claude", "codex"])
  await s.poll()
  assert.deepEqual([existsSync(join(s.root, "claude.args")), existsSync(join(s.root, "codex.args"))], [false, false])
  const [machine] = await s.db.select({ setup: everyplaceMachines.setup }).from(everyplaceMachines)
  assert.deepEqual(machine!.setup!.runs, { on: false, agents: {} })
})

test("the data block fence changes every time and nothing in the request can close it", () => {
  const first = buildPrompt({ prompt: "Do it.", payload: "{}" })
  const second = buildPrompt({ prompt: "Do it.", payload: "{}" })
  assert.notEqual(first, second)
  const fence = /<<<(webhook-data-[0-9a-f]+)/.exec(first)![1]!
  assert.equal(first.split(fence).length, 4)
})

test("turning webhooks on covers one pairing, so another workspace can't run anything here", async (t) => {
  const s = await setup(t, ["t3"])
  const output: string[] = []
  const run = (...args: string[]) => main(args, { env: s.env, log: (line: string) => output.push(line) })
  await run("webhooks", "enable")
  assert.ok(output.includes("Webhooks on this computer: on"))
  await run("unpair")
  await assert.rejects(run("webhooks", "enable"), /Pair this computer first/)

  const [, other] = await privateWorkspaces(s.db, "someone-else")
  s.approve("someone-else", other!.id)
  assert.equal(await run("pair", "--server", s.config.server), 0)
  output.length = 0
  await run("webhooks", "status")
  assert.deepEqual(output, ["Webhooks on this computer: off"])
  let asked = false
  await takeWebhooks({ post: async () => { asked = true; return { deliveries: [] } }, config: JSON.parse(readFileSync(s.where.config, "utf8")), where: s.where, env: s.env, log: () => {} })
  assert.equal(asked, false)
})

test("nothing runs when the start can't be confirmed, so a lapsed claim never runs twice", async (t) => {
  const s = await setup(t, ["t3"])
  await s.send()
  await main(["webhooks", "enable"], { env: s.env, log: () => {} })
  const post = realPost(s.config.server)
  const offline = async (server: string, path: string, body: { action: string }, token: string) => {
    if (body.action === "report") throw new Error("offline")
    return post(server, path, body, token)
  }
  await s.poll(offline)
  assert.equal(existsSync(join(s.root, "t3.args")), false)
  assert.equal((await s.delivery()).state, "claimed")

  // The claim lapses and the next poll runs it.
  await s.db.update(webhookDeliveries).set({ claimedAt: Date.now() - 11 * 60_000 })
  await s.poll()
  const row = await s.delivery()
  assert.deepEqual([row.state, row.sessionId], ["finished", "thr_1"])
})

test("signed PR comments run once in order, never using a session id from the body", async t => {
  const view = { threadId: "local", projectId: base.project, providerInstanceId: base.provider, model: base.model,
    pendingRequestCount: 0, activeRunId: null, archived: false, settled: false, snoozed: false, parentThreadId: null }
  const s = await setup(t, ["t3"], {
    t3: `echo "$@" >> "$EVERYPLACE_TEST_HOME/calls"
case "$2" in
  start) echo "Thread local" >&2 ;;
  show) cat "$EVERYPLACE_TEST_HOME/view" ;;
esac`,
  })
  const snapshot = (pendingRequestCount: number, runtimeMode = "approval-required") => writeFileSync(join(s.root, "view"), JSON.stringify({ thread: { ...view, pendingRequestCount, runtimeMode } }))
  snapshot(0)
  const secret = "s".repeat(20)
  const made = await createWebhook(s.db, "owner", v.parse(WebhookBody, {
    ...base, id: s.ws.id, machineId: s.config.machineId, replayKey: "{{header.x-github-delivery}}",
    signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret },
  }))
  const token = new URL(made.url).pathname.split("/")[4]!
  const send = async (id: string, number = 1) => {
    const body = JSON.stringify({ repository: { full_name: "owner/repo" }, issue: { number, pull_request: { url: "pr" } }, comment: { id }, sessionId: "--untrusted" })
    const headers = { "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"), "x-github-delivery": id }
    return receiveWebhook(s.db, { id: made.id, token }, new Request("https://example.org/hook", { method: "POST", body, headers }))
  }
  const enable = () => main(["webhooks", "enable", "--reuse-pr", made.id], { env: s.env, log: () => {} })
  await enable()
  await send("first")
  assert.equal((await send("first")).outcome, "duplicate")
  await send("second")
  await s.poll()
  assert.match(s.read("calls"), /^thread start .*\nthread show local .*\nthread show local .*\nthread send local - --wait\n$/)
  assert.ok(s.read("t3.stdin").includes("second"))
  assert.ok(!s.read("calls").includes("--untrusted"))
  await send("third", 2)
  await s.poll()
  snapshot(0, "full-access")
  await send("changed-mode", 2)
  await s.poll()
  assert.equal(s.read("calls").match(/thread send/g)?.length, 1)
  snapshot(1)
  await send("fourth")
  await s.poll()
  snapshot(0)
  await send("fifth")
  await s.poll()
  assert.equal(s.read("calls").match(/thread send/g)?.length, 1)
  assert.equal(s.read("calls").match(/thread start/g)?.length, 2)
  await enable()
  await send("sixth")
  await s.poll()
  assert.equal(s.read("calls").match(/thread start/g)?.length, 3)
})

test("an unsigned request cannot opt itself into PR reuse", async t => {
  const s = await setup(t, ["t3"])
  const id = await s.send({ machineId: s.config.machineId, replayKey: "{{body.title}}" })
  await main(["webhooks", "enable", "--reuse-pr", id], { env: s.env, log: () => {} })
  await s.poll()
  assert.equal(existsSync(join(s.root, "t3.args")), false)
  assert.match((await s.delivery()).detail!, /signed/)
})

for (const runner of ["claude", "codex"]) test(`PR follow-ups resume the local ${runner} session only under the same grant and project`, async t => {
  const s = await setup(t, [runner])
  const hook = "wh_test"
  const enable = () => main(["webhooks", "enable", "--reuse-pr", hook], { env: s.env, log: () => {} })
  const sessions: string[] = []
  async function send(id: string, project = s.root) {
    const delivery = { ...base, id, provider: runner, project, options: {}, webhook: { id: hook, name: "Review", pullRequest: "owner/repo#1" }, payload: "{}" }
    const post = async (_server: string, _path: string, body: { action: string, status: string, sessionId: string }) => {
      if (body.action === "claim") return { deliveries: [delivery] }
      if (body.status === "finished") sessions.push(body.sessionId)
      return { recorded: true }
    }
    await takeWebhooks({ post, config: s.config, where: s.where, env: s.env, log() {} })
    await settled()
    return s.read(runner + ".args")
  }
  await enable()
  assert.doesNotMatch(await send("one"), /resume/)
  assert.match(await send("two"), /resume/)
  assert.equal(sessions[0], sessions[1])
  await send("two")
  assert.equal(sessions.length, 2)
  assert.doesNotMatch(await send("three", join(s.root, "bin")), /resume/)
  await enable()
  assert.doesNotMatch(await send("four"), /resume/)
})

test("streaming large single-line runner output avoids per-chunk split scans with and without onLine", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-hooks-stream-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, "bin")
  mkdirSync(bin, { recursive: true })
  const writeNodeBin = (name: string, script: string) => {
    const file = join(bin, name)
    writeFileSync(file, `#!${process.execPath}\n${script}\n`)
    chmodSync(file, 0o755)
  }
  // Emit ~1.5 MB single-line JSON in 16 KB chunks without trailing newline for claude (no onLine)
  // and with a thread.started line followed by ~1.5 MB single-line JSON for codex (with onLine).
  writeNodeBin("claude", `
    const chunk = "a".repeat(16384)
    process.stdout.write('{"is_error":false,"result":"')
    for (let i = 0; i < 96; i++) process.stdout.write(chunk)
    process.stdout.write('"}')
  `)
  writeNodeBin("codex", `
    const chunk = "b".repeat(16384)
    process.stdout.write('{"type":"thread.started","thread_id":"cx_big"}\\n{"type":"item","text":"')
    for (let i = 0; i < 96; i++) process.stdout.write(chunk)
    process.stdout.write('"}')
  `)
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin` }
  let newlineSplits = 0
  const origSplit = String.prototype.split
  t.mock.method(String.prototype, "split", function (this: string, sep: unknown, limit?: number) {
    if (sep === "\n") newlineSplits++
    return origSplit.call(this, sep as string, limit)
  })

  newlineSplits = 0
  let claudeSession = ""
  await runners.claude({ project: root, options: {} }, { cwd: root, env, started: (id: string) => { claudeSession = id }, input: "hi" })
  assert.match(claudeSession, /^[0-9a-f-]{36}$/)
  assert.ok(newlineSplits <= 2, `expected no per-chunk split("\\n") without onLine, got ${newlineSplits}`)

  newlineSplits = 0
  let codexSession = ""
  const codexRes = await runners.codex({ project: root, options: {} }, { cwd: root, env, started: (id: string) => { codexSession = id }, input: "hi" })
  assert.deepEqual(codexRes, { status: "finished", sessionId: "cx_big" })
  assert.equal(codexSession, "cx_big")
  assert.ok(newlineSplits <= 2, `expected no per-chunk split("\\n") with onLine, got ${newlineSplits}`)
})

test("execute delivers exact lines across chunk boundaries, CRLF, split UTF-8, EOF, errors, and timeout", async t => {
  const seen: Array<[string, string]> = []
  // Script writes multi-chunk lines, empty lines, CRLF split across writes, multi-byte UTF-8 split mid-codepoint,
  // stderr lines, and an unterminated trailing line on stdout.
  const childScript = `
    const w = (s, b) => new Promise(r => s.write(b, r))
    const rocket = Buffer.from("🚀", "utf8") // 4 bytes
    await w(process.stdout, "part1-")
    await w(process.stdout, "part2\\n\\nalpha\\r")
    await w(process.stdout, "\\nbeta\\r\\n")
    await w(process.stdout, rocket.subarray(0, 2))
    await w(process.stdout, rocket.subarray(2))
    await w(process.stdout, "-tail")
    await w(process.stderr, "err1\\nerr2")
  `
  const res = await execute(process.execPath, ["--input-type=module", "-e", childScript], {
    input: "",
    onLine: (name: string, line: string) => seen.push([name, line]),
  })
  assert.equal(res.code, 0)
  assert.equal(res.timedOut, false)
  assert.deepEqual(
    seen.filter(([n]) => n === "stdout").map(([, l]) => l),
    ["part1-part2", "", "alpha\r", "beta\r", "🚀-tail"],
  )
  assert.deepEqual(
    seen.filter(([n]) => n === "stderr").map(([, l]) => l),
    ["err1", "err2"],
  )

  // Trailing newline must NOT emit an extra empty line on EOF.
  const withNl: string[] = []
  await execute(process.execPath, ["-e", "process.stdout.write('only-one\\n')"], {
    input: "",
    onLine: (name: string, line: string) => { if (name === "stdout") withNl.push(line) },
  })
  assert.deepEqual(withNl, ["only-one"])

  // Without onLine, stdout/stderr are still captured cleanly.
  const noCb = await execute(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { input: "" })
  assert.deepEqual({ code: noCb.code, stdout: noCb.stdout, stderr: noCb.stderr, timedOut: noCb.timedOut }, { code: 3, stdout: "out", stderr: "err", timedOut: false })

  // Spawn ENOENT error resolves with code null and error message, without leaking timer.
  const missing = await execute("/nonexistent/binary/everyplace-test-missing", [], { input: "" })
  assert.equal(missing.code, null)
  assert.equal(missing.timedOut, false)
  assert.match(missing.stderr, /ENOENT/)

  // Timeout marks timedOut and terminates the child with SIGTERM.
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = execute(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { input: "" })
  t.mock.timers.tick(2 * 60 * 60_000)
  const timed = await pending
  assert.equal(timed.timedOut, true)
})

test("a failed authentication probe leaves the working alternative available", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "auth-probe-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = fakeBinaries(root, ["claude", "codex"], { claude: "exit 1" })
  const agents = await signedInRunners({ claude: true, codex: true }, { PATH: `${bin}:/usr/bin:/bin` })
  assert.deepEqual(agents, { claude: false, codex: true })
})

test("a conflicting tasks file produces a failed delivery report", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "tasks-file-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const where = { data }
  const config = { server: "https://example.test", token: "test" }
  setWebhooks(where, config, true)
  writeFileSync(join(data, "tasks"), "")
  const reports: string[] = []
  const post = async (_server: string, _path: string, body: { action: string; status: string; detail: string }) => {
    if (body.action === "claim") return { deliveries: [{ id: "delivery", webhook: { id: "hook", name: "Test" }, project: "" }] }
    reports.push(body.status + " " + body.detail)
    return { recorded: true }
  }
  await takeWebhooks({ post, config, where, env: { PATH: data }, log() {} })
  await settled()
  assert.match(reports[0]!, /^failed Could not create the tasks folder/)
})
