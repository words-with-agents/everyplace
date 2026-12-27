import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { connectState, startConnect } from "../cli/src/connect.mjs"
import { connectDir, createHost, startHandler } from "../cli/src/connect-host.mjs"
import { drop } from "../cli/src/drop.mjs"

const MESSAGE = "Drop drop-1, version 2: the owner asked for a new session to work on this drop. Read the drop and its Agent thread in Drop with your Drop tools and reply there.\n"

async function until(check, ms = 3000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out")
    await sleep(10)
  }
}

/**
 * Fake agents that record their arguments, folder and stdin and count their runs. Nothing real starts:
 * PATH holds only these. Each one waits while the `hold` file exists, so a test can see a run still going.
 */
const SCRIPTS = {
  t3: 'echo "Thread thr_9" >&2',
  claude: 'echo \'{"is_error":false,"result":"ok"}\'',
  codex: 'echo \'{"type":"thread.started","thread_id":"cx_1"}\'',
}

function place(t, bins = SCRIPTS) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-connect-start-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, "bin")
  const project = join(root, "project")
  mkdirSync(bin)
  mkdirSync(project)
  for (const [name, body] of Object.entries(bins)) {
    writeFileSync(join(bin, name), [
      "#!/bin/sh",
      "PATH=/usr/bin:/bin",
      `printf '%s\\n' "$@" > "${root}/${name}.args"`,
      `pwd > "${root}/${name}.cwd"`,
      `cat > "${root}/${name}.stdin"`,
      `echo x >> "${root}/runs"`,
      body,
      `while [ -f "${root}/hold" ]; do sleep 0.02; done`,
      "",
    ].join("\n"), { mode: 0o755 })
  }
  const read = file => readFileSync(join(root, file), "utf8")
  return {
    root, project, where: { data: join(root, "data"), home: join(root, "home") }, env: { PATH: bin }, read,
    runs: () => existsSync(join(root, "runs")) ? read("runs").length / 2 : 0,
    hold: () => writeFileSync(join(root, "hold"), ""),
    release: () => rmSync(join(root, "hold"), { force: true }),
  }
}

// An app to keep settings for, until a test reads a feed from its own fake Drop.
const PLACEHOLDER = "https://drop.test"
const signIn = (origin, extra) => ({ origin, resource: `${origin}/api/agent/feed`, clientId: "c", tokenEndpoint: `${origin}/token`, accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000, ...extra })
const run = (argv, where, out = []) => {
  const state = connectState(connectDir(where))
  if (!state.origins().length) state.save(signIn(PLACEHOLDER), { enabled: false })
  return drop(argv, { where, log: line => out.push(line) })
}
const status = async (where) => {
  const out = []
  await run(["status"], where, out)
  return out.join("\n")
}

/** A handler with its log, and a helper that waits until `count` runs have exited. */
function handler(s, now) {
  const logs = []
  const handle = startHandler({ dir: connectDir(s.where), where: s.where, env: s.env, logger: { info: entry => logs.push(entry) }, now })
  const start = (e, context) => handle(e, context ?? { origin: PLACEHOLDER, onTurn() {} })
  const exits = () => logs.filter(entry => entry.dropStart?.event === "exited")
  return { start, logs, exits, exited: count => until(() => exits().length >= count) }
}

const event = (id, extra = {}) => ({ seq: 1, id, kind: "start", dropId: "drop-1", version: 2, session: null, createdAt: new Date().toISOString(), ...extra })

/** A Drop on loopback whose feed answers with `feed` first, then 204. */
async function fakeDrop(t) {
  const seen = []
  const feed = []
  const server = createServer((req, res) => {
    let text = ""
    req.on("data", chunk => { text += chunk })
    req.on("end", async () => {
      const path = new URL(req.url, "http://drop").pathname
      seen.push({ path, at: Date.now(), body: text ? JSON.parse(text) : undefined })
      const [code, body] = path.endsWith("/ack") ? [200, { recorded: true }] : feed.shift() ?? (await sleep(20), [204])
      res.writeHead(code, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => {
    server.closeAllConnections()
    server.close(resolve)
  }))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { origin, feed, reads: () => seen.filter(call => !call.path.endsWith("/ack")), acks: () => seen.filter(call => call.path.endsWith("/ack")) }
}

/** The reader as `link serve` wires it: `start` runs the real handler, wakes a stub that answers `wake`. */
async function reader(t, s, { wake = () => ({ status: "delivered", via: "t3", session: "t3:thr" }) } = {}) {
  const site = await fakeDrop(t)
  const state = connectState(connectDir(s.where))
  state.disconnect(PLACEHOLDER)
  state.save(signIn(site.origin))
  const woken = []
  const h = handler(s)
  const host = { find: () => true, send: async (e) => (woken.push(e.id), wake(e)), start: h.start, turnEnded: async () => true }
  const connect = startConnect({ dir: connectDir(s.where), host, logger: { info: () => {} }, idleMs: 20, gapMs: 10 })
  t.after(() => connect.stop())
  return { ...site, ...h, woken }
}

describe("connect start", { concurrency: 8 }, () => {
test("a start event runs one session in the project and is acknowledged with its id before the run ends", async t => {
  const s = place(t)
  s.hold()
  const site = await reader(t, s)
  await run(["enable", "--allow-start"], s.where)
  site.feed.push([200, { events: [event("ev-1", { project: s.project })], cursor: 1 }])
  await until(() => site.acks().length === 1)
  assert.deepEqual(site.acks()[0].body, { id: "ev-1", status: "delivered", via: "t3", session: "t3:thr_9" })
  assert.equal(site.exits().length, 0, "the run is still going")
  assert.equal(s.runs(), 1)
  assert.deepEqual(s.read("t3.args").trim().split("\n"), ["thread", "start", s.project, "-", "--title", "Drop drop-1", "--wait"])
  assert.equal(s.read("t3.stdin"), MESSAGE)
  s.release()
  await site.exited(1)
  assert.deepEqual(site.exits()[0].dropStart, { event: "exited", id: "ev-1", runner: "t3", status: "finished", session: "t3:thr_9" })
  await until(() => site.acks().length === 2)
  assert.deepEqual(site.acks()[1].body, { id: "ev-1", status: "ended" })
})

test("a pending Claude start does not block later polls or acknowledge a reserved id", async t => {
  const s = place(t, { claude: SCRIPTS.claude })
  const site = await reader(t, s)
  await run(["enable", "--allow-start"], s.where)
  s.hold()
  const start = event("ev-c", { project: s.project })
  site.feed.push([200, { events: [start], cursor: 1 }])
  await until(() => s.runs() === 1)
  site.feed.push([200, { events: [start, event("ev-w", { kind: "comment", session: "t3:thr" })], cursor: 2 }])
  try {
    await until(() => site.acks().length > 0)
    assert.deepEqual(site.acks().map(call => call.body.id), ["ev-w"])
    assert.deepEqual(site.woken, ["ev-w"])
  } finally {
    s.release()
    await site.exited(1)
  }
  await until(() => site.acks().length >= 2)
  assert.equal(site.acks()[1].body.status, "delivered")
  assert.equal(s.runs(), 1)
})

test("without T3, the first installed CLI runs in the project folder and lets the tool pick its model", async t => {
  const s = place(t, { claude: SCRIPTS.claude, codex: SCRIPTS.codex })
  await run(["enable", "--allow-start"], s.where)
  const h = handler(s)
  const ack = await h.start(event("ev-c", { project: s.project }))
  assert.equal(ack.status, "delivered")
  assert.equal(ack.via, "claude")
  assert.match(ack.session, /^claude:[\da-f-]{36}$/)
  assert.equal(h.exits().length, 1)
  assert.equal(s.read("claude.cwd").trim(), s.project)
  assert.deepEqual(s.read("claude.args").trim().split("\n"), ["-p", "--session-id", ack.session.slice("claude:".length), "--output-format", "json", "--allowedTools=mcp__everyplace__search,mcp__everyplace__execute,mcp__everyplace__write,mcp__everyplace__skills"])
  assert.equal(s.read("claude.stdin"), MESSAGE)
})

test("without T3 a relative folder remains the working directory", async t => {
  const s = place(t, { claude: SCRIPTS.claude })
  await run(["enable", "--allow-start"], s.where)
  const project = relative(process.cwd(), s.project)
  assert.equal((await handler(s).start(event("ev-relative", { project }))).status, "delivered")
  assert.equal(s.read("claude.cwd").trim(), s.project)
})

test("the configured provider and model pick the runner and reach it", async t => {
  const s = place(t, { claude: SCRIPTS.claude, codex: SCRIPTS.codex })
  await run(["enable", "--allow-start", "--start-provider", "codex", "--start-model", "gpt-test"], s.where)
  const h = handler(s)
  assert.deepEqual(await h.start(event("ev-x", { project: s.project })), { status: "delivered", via: "codex", session: "codex:cx_1" })
  await h.exited(1)
  assert.deepEqual(s.read("codex.args").trim().split("\n"), ["exec", "--json", "--model", "gpt-test", "-"])
})

test("a T3 provider with no model does not run and status says a model is needed", async t => {
  const s = place(t)
  await run(["enable", "--allow-start", "--start-provider", "claudeAgent"], s.where)
  const h = handler(s)
  assert.deepEqual(await h.start(event("ev-m", { project: "everyplace" })), { status: "failed" })
  assert.equal(s.runs(), 0)
  assert.match(await status(s.where), /Last start error: .*--start-model/)
})

test("with starting off, or with no project, nothing runs and the event is acknowledged failed once", async t => {
  const s = place(t)
  const site = await reader(t, s)
  site.feed.push([200, { events: [event("ev-off", { project: s.project })], cursor: 1 }])
  await until(() => site.acks().length === 1 && site.reads().length > 3)
  await run(["enable", "--allow-start"], s.where)
  site.feed.push([200, { events: [event("ev-np")], cursor: 2 }])
  await until(() => site.acks().length === 2 && site.reads().length > 6)
  assert.deepEqual(site.acks().map(call => call.body), [{ id: "ev-off", status: "failed" }, { id: "ev-np", status: "failed" }])
  assert.equal(s.runs(), 0)
})

test("a runner that fails before naming a session is acknowledged failed once and never runs again", async t => {
  const s = place(t, { codex: "exit 1" })
  const site = await reader(t, s)
  await run(["enable", "--allow-start"], s.where)
  const fresh = event("ev-f", { project: s.project })
  site.feed.push([200, { events: [fresh], cursor: 1 }])
  await until(() => site.acks().length === 1)
  site.feed.push([200, { events: [fresh], cursor: 1 }])
  await until(() => site.acks().length === 2 && site.reads().length > 4)
  assert.deepEqual(site.acks().map(call => call.body), [{ id: "ev-f", status: "failed" }, { id: "ev-f", status: "failed" }])
  assert.equal(s.runs(), 1)
  assert.match(await status(s.where), /Last start error: Codex exited with code 1/)
})

test("Claude's reserved id is not delivery when launch fails", async t => {
  const s = place(t, { claude: "exit 1" })
  await run(["enable", "--allow-start"], s.where)
  const h = handler(s)
  const ack = await h.start(event("ev-c", { project: s.project }))
  await h.exited(1)
  assert.deepEqual(ack, { status: "failed" })
  assert.match(await status(s.where), /Last start error: Claude exited with code 1/)
})

test("a different Drop origin needs its own permission to start", async t => {
  const s = place(t)
  const site = await reader(t, s)
  connectState(connectDir(s.where)).save(signIn("https://first.example"), { enabled: false, starts: true })
  site.feed.push([200, { events: [event("ev-other", { project: s.project })], cursor: 1 }])
  await until(() => site.acks().length > 0)
  assert.deepEqual(site.acks()[0].body, { id: "ev-other", status: "failed" })
  assert.equal(s.runs(), 0)
  const text = await status(s.where)
  assert.match(text, new RegExp(`${site.origin}\\n  Reader: on\\n  Start sessions: off`))
  assert.match(text, /first\.example\n  Reader: off\n  Start sessions: on/)
})

test("an unacknowledged start survives a restart beyond the quota window", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  const first = handler(s)
  const ack = await first.start(event("ev-r", { project: s.project }))
  await first.exited(1)
  await run(["enable", "--no-allow-start"], s.where)
  assert.deepEqual(await handler(s, () => Date.now() + 7200_000).start(event("ev-r", { project: s.project })), ack)
  assert.equal(s.runs(), 1)
})

test("a second start while one runs does not run", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  s.hold()
  const h = handler(s)
  assert.equal((await h.start(event("ev-1", { project: s.project }))).status, "delivered")
  assert.deepEqual(await h.start(event("ev-2", { project: s.project })), { status: "failed" })
  assert.equal(s.runs(), 1)
  assert.match(await status(s.where), /Last start error: Another session/)
  s.release()
  await h.exited(1)
  assert.equal((await h.start(event("ev-3", { project: s.project }))).status, "delivered")
  await h.exited(2)
})

test("the seventh start in an hour does not run, and one an hour later does", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  let clock = Date.now()
  const h = handler(s, () => clock)
  for (let n = 1; n <= 6; n++) {
    assert.equal((await h.start(event(`ev-${n}`, { project: s.project }))).status, "delivered")
    await h.exited(n)
    clock += 60_000
  }
  assert.deepEqual(await h.start(event("ev-7", { project: s.project })), { status: "failed" })
  assert.equal(s.runs(), 6)
  assert.match(await status(s.where), /Last start error: .*6 new sessions/)
  clock += 55 * 60_000
  assert.equal((await h.start(event("ev-8", { project: s.project }))).status, "delivered")
  await h.exited(7)
})

test("a project path that is not a folder does not run", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  const file = join(s.root, "file.txt")
  writeFileSync(file, "")
  const h = handler(s)
  for (const project of [join(s.root, "missing"), file, "--base-dir=/tmp"])
    assert.deepEqual(await h.start(event(`ev-${project}`, { project })), { status: "failed" })
  assert.equal(s.runs(), 0)
})

/** T3's projects: `[id, title, root, deletedAt, archivedAt, defaultModel]`, and threads: `[project, createdAt, modelSelection, deletedAt]`. */
function t3Projects(s, rows, threads = []) {
  const dir = join(s.where.home, ".t3", "userdata")
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, "statev2.sqlite"))
  db.exec("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, default_model_selection_json TEXT)")
  for (const [id, title, root, deleted = null, archived = null, model = null] of rows) db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?)").run(id, title, root, deleted, archived, model && JSON.stringify(model))
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL)")
  threads.forEach(([project, createdAt, modelSelection, deleted = null], index) => db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(`thr-${index}`, project, createdAt, deleted, JSON.stringify(modelSelection ? { modelSelection } : {})))
  db.close()
}

function repo(s, name, remote) {
  const root = join(s.root, name)
  execFileSync("git", ["init", "-q", root])
  execFileSync("git", ["-C", root, "remote", "add", "origin", remote])
  return root
}

test("a project name starts in the one T3 project with that id, title or git remote", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  t3Projects(s, [
    ["p-title", "acme/site", s.project],
    ["p-ssh", "Docs", repo(s, "docs", "git@github.com:acme/docs.git")],
    ["p-https", "API", repo(s, "api", "https://github.com/acme/api")],
    ["p-gone", "acme/site", s.project, "2026-12-16T10:00:00Z"],
    ["p-archived", "acme/site", s.project, null, "2026-12-16T10:00:00Z"],
  ])
  const h = handler(s)
  let runs = 0
  for (const [project, id] of [["acme/site", "p-title"], ["p-title", "p-title"], ["acme/docs", "p-ssh"], ["acme/api", "p-https"]]) {
    assert.equal((await h.start(event(`ev-${project}`, { project }))).status, "delivered")
    await h.exited(++runs)
    assert.equal(s.read("t3.args").split("\n")[2], id)
  }
})

const SELECTED = { instanceId: "codex", model: "gpt-9", options: [] }
const NEWEST = { instanceId: "claudeAgent", model: "opus-9", options: [] }

test("a T3 start with no configured model uses the project's newest thread's provider and model", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  t3Projects(s, [["p-1", "site", s.project]], [
    ["p-1", "2026-12-10T10:00:00Z", SELECTED],
    ["p-1", "2026-12-12T10:00:00Z", NEWEST],
    ["p-1", "2026-12-14T10:00:00Z", SELECTED, "2026-12-15T10:00:00Z"],
    ["p-1", "2026-12-15T10:00:00Z", null],
    ["p-2", "2026-12-16T10:00:00Z", SELECTED],
  ])
  const h = handler(s)
  assert.equal((await h.start(event("ev-a", { project: "site" }))).status, "delivered")
  await h.exited(1)
  assert.deepEqual(s.read("t3.args").trim().split("\n"), ["thread", "start", "p-1", "-", "--provider", "claudeAgent", "--model", "opus-9", "--title", "Drop drop-1", "--wait"])
})

test("a T3 project with its own default model, or the configured provider and model, is left as it is", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  t3Projects(s, [["p-1", "site", s.project, null, null, SELECTED], ["p-2", "other", s.project], ["p-3", "empty", s.project]], [["p-1", "2026-12-12T10:00:00Z", NEWEST], ["p-2", "2026-12-12T10:00:00Z", NEWEST]])
  const h = handler(s)
  await h.start(event("ev-a", { project: "site" }))
  await h.exited(1)
  assert.deepEqual(s.read("t3.args").trim().split("\n"), ["thread", "start", "p-1", "-", "--title", "Drop drop-1", "--wait"])
  await h.start(event("ev-c", { project: "empty" }))
  await h.exited(2)
  assert.deepEqual(s.read("t3.args").trim().split("\n"), ["thread", "start", "p-3", "-", "--title", "Drop drop-1", "--wait"])
  await run(["enable", "--start-provider", "codex", "--start-model", "gpt-1"], s.where)
  await h.start(event("ev-b", { project: "other" }))
  await h.exited(3)
  assert.deepEqual(s.read("t3.args").trim().split("\n"), ["thread", "start", "p-2", "-", "--provider", "codex", "--model", "gpt-1", "--title", "Drop drop-1", "--wait"])
})

test("a T3 state that cannot be read starts nothing and status says why", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  t3Projects(s, [["p-1", "site", s.project]])
  writeFileSync(join(s.where.home, ".t3", "userdata", "statev2.sqlite"), "not a database")
  const h = handler(s)
  assert.deepEqual(await h.start(event("ev-d", { project: "site" })), { status: "failed" })
  assert.equal(s.runs(), 0)
  assert.match(await status(s.where), /Last start error: .*could not be read/)
})

test("status shows the runner's own reason when a start fails", async t => {
  const s = place(t, { t3: 'echo "Project has no default model selection." >&2; exit 1' })
  await run(["enable", "--allow-start"], s.where)
  const h = handler(s)
  assert.deepEqual(await h.start(event("ev-r", { project: s.project })), { status: "failed" })
  await h.exited(1)
  assert.match(await status(s.where), /Last start error: .*Project has no default model selection\./)
})

test("a project name that matches no T3 project, or more than one, does not run and status says why", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  t3Projects(s, [
    ["p-1", "site", s.project],
    ["p-2", "site", s.project],
    ["p-3", "One", repo(s, "one", "git@github.com:acme/docs.git")],
    ["p-4", "Two", repo(s, "two", "https://github.com/acme/docs.git")],
    ["p-5", "acme/api", s.project],
    ["p-6", "API", repo(s, "api", "https://github.com/acme/api.git")],
  ])
  const h = handler(s)
  for (const [project, reason] of [["acme/api", /More than one T3 project/], ["site", /More than one T3 project/], ["acme/docs", /More than one T3 project/], ["docs", /No T3 project/], ["Site", /No T3 project/], ["acme/site", /No T3 project/]]) {
    assert.deepEqual(await h.start(event(`ev-${project}`, { project })), { status: "failed" })
    assert.match(await status(s.where), reason)
  }
  assert.equal(s.runs(), 0)
})

test("wake kinds still wait for Drop to send a failed fresh wake again", async t => {
  const s = place(t)
  await run(["enable", "--allow-start"], s.where)
  const site = await reader(t, s, { wake: e => e.id === "ev-w" ? { status: "failed" } : { status: "delivered", via: "t3", session: "t3:thr" } })
  site.feed.push([200, { events: [event("ev-w", { kind: "comment", messageId: "m1", session: "t3:thr" }), event("ev-d", { kind: "decision", questionId: "q1", session: "t3:thr" })], cursor: 2 }])
  await until(() => site.acks().length === 1 && site.reads().length > 3)
  assert.deepEqual(site.woken, ["ev-w", "ev-d"])
  assert.deepEqual(site.acks().map(call => call.body), [{ id: "ev-d", status: "delivered", via: "t3", session: "t3:thr" }])
  assert.equal(s.runs(), 0)
})

test("enable and disable keep the start settings, and status shows them", async t => {
  const s = place(t)
  await run(["enable", "--allow-start", "--start-provider", "codex", "--start-model", "gpt-test"], s.where)
  await run(["disable"], s.where)
  await run(["enable"], s.where)
  assert.match(await status(s.where), /Start sessions: on, codex, gpt-test/)
  await run(["enable", "--no-allow-start"], s.where)
  const text = await status(s.where)
  assert.match(text, /Start sessions: off/)
  assert.match(text, /Last start error: none/)
})

test("the host names the T3 projects a start can open, newest thread first, and none without T3", async t => {
  const s = place(t)
  const names = env => createHost({ dir: connectDir(s.where), where: s.where, env, logger: { info() {} } }).projects()
  assert.deepEqual(names(s.env), [])
  t3Projects(s, [
    ["p-old", "old", s.project],
    ["p-new", "new", s.project],
    ["p-quiet", "quiet", s.project],
    ["p-twin", "twin", s.project],
    ["p-twin-2", "twin", s.project],
    ["p-gone", "gone", s.project, "2026-12-16T10:00:00Z"],
    ["p-archived", "archived", s.project, null, "2026-12-16T10:00:00Z"],
  ], [["p-old", "2026-12-10T10:00:00Z"], ["p-new", "2026-12-14T10:00:00Z"], ["p-old", "2026-12-15T10:00:00Z", null, "2026-12-15T11:00:00Z"]])
  assert.deepEqual(names(s.env), ["new", "old", "quiet"])
  assert.deepEqual(names({ PATH: join(s.root, "none") }), [])
  writeFileSync(join(s.where.home, ".t3", "userdata", "statev2.sqlite"), "not a database")
  assert.deepEqual(names(s.env), [])
})
})
