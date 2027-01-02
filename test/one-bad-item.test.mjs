import assert from "node:assert/strict"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { createEventLog } from "fleetlink/stream"
import { createSpanRecorder } from "fleetlink/trace"
import { createSender } from "../cli/src/link-send.mjs"
import { claudePool } from "../cli/src/files.mjs"
import { createSessions, sessionSources } from "../cli/src/link-sessions.mjs"
import { ANTIGRAVITY_ID, CLAUDE_ID, CODEX_ID, antigravity, fixtures } from "./link-fixtures.mjs"

const GOOD = [`antigravity:${ANTIGRAVITY_ID}`, `claude:${CLAUDE_ID}`, `codex:${CODEX_ID}`]
const BAD_ID = "0199abcd-9999-4999-8999-999999999999"

/** A computer with one good session per agent, and what `list` answers on it. */
function computer(t) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-one-bad-"))
  const locked = []
  t.after(() => {
    for (const path of locked) chmodSync(path, 0o700)
    rmSync(root, { recursive: true, force: true })
  })
  const made = fixtures(root, root)
  mkdirSync(join(root, "demo"))
  mkdirSync(join(root, "other"))
  const conversation = antigravity(made.where.home, root)
  conversation.close()
  const warned = []
  const open = (sources = sessionSources(made.env, made.where)) => {
    const sender = createSender({ env: made.env, home: made.where.home, pool: claudePool(made.where.home, made.env) })
    t.after(() => sender.close())
    const sessions = createSessions({ sources, events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn: event => warned.push(event.link) }, t3Dir: join(made.where.home, ".t3"), sendable: sender.describe, pollMs: 0 })
    t.after(() => sessions.close())
    return sessions
  }
  const lock = path => {
    chmodSync(path, 0o000)
    locked.push(path)
  }
  return { ...made, open, lock, warned, conversation }
}

const goodIds = async sessions => (await sessions.list()).sessions.map(session => session.id).filter(id => GOOD.includes(id)).sort()

/** One entry nobody can read, next to the good ones. */
const badItems = {
  "the Claude account root": ({ env, where, lock, project }) => {
    env.CLAUDE_CONFIG_DIR = dirname(dirname(project))
    env.TELEPROXY_POOL_DIR = join(where.home, "pool")
    const accounts = join(env.TELEPROXY_POOL_DIR, "claude")
    mkdirSync(accounts, { recursive: true })
    lock(accounts)
  },
  "another Claude account": ({ env, project, lock }) => {
    env.TELEPROXY_POOL_DIR = join(project, "..", "..", "..", "..")
    const projects = join(env.TELEPROXY_POOL_DIR, "claude", "other", "projects")
    mkdirSync(projects, { recursive: true })
    lock(projects)
  },
  "a Claude project folder": ({ project, lock }) => {
    const folder = join(dirname(project), "-work-locked")
    mkdirSync(folder)
    writeFileSync(join(folder, `${BAD_ID}.jsonl`), "{}\n")
    lock(folder)
  },
  "a Claude transcript": ({ project, claude, lock }) => {
    const path = join(project, `${BAD_ID}.jsonl`)
    copyFileSync(claude, path)
    lock(path)
  },
  "a Codex day folder": ({ codex, lock }) => {
    const folder = join(dirname(codex), "..", "17")
    mkdirSync(folder)
    lock(folder)
  },
  "a Codex transcript": ({ codex, lock }) => {
    const path = join(dirname(codex), `rollout-2026-12-16T11-00-00-${BAD_ID}.jsonl`)
    copyFileSync(codex, path)
    lock(path)
  },
}

describe("one unreadable entry hides only itself and is counted", { concurrency: 4, skip: process.getuid?.() === 0 && "root reads every file" }, () => {
  for (const [name, add] of Object.entries(badItems)) {
    test(name, async t => {
      const made = computer(t)
      add(made)
      const sessions = made.open()
      assert.deepEqual(await goodIds(sessions), GOOD)
      assert.deepEqual(made.warned.map(({ event, count }) => ({ event, count })), [{ event: "sessions_skipped", count: 1 }])
      assert.match(made.warned[0].message, /^EACCES: permission denied/)
      assert.equal((await sessions.list({ ids: GOOD })).sessions.length, GOOD.length)
    })
  }

  for (const tool of ["antigravity", "claude", "codex"]) {
    test(`every ${tool} session failing to list`, async t => {
      const { env, where, open, warned } = computer(t)
      const base = sessionSources(env, where)
      let broken = true
      const files = async options => {
        if (broken) throw new Error("unreadable")
        return base[tool].files(options)
      }
      const sessions = open({ ...base, [tool]: { ...base[tool], files } })
      assert.deepEqual(await goodIds(sessions), GOOD.filter(id => !id.startsWith(tool)))
      assert.equal(warned.at(-1).event, "sessions_refresh_failed")
      broken = false
      assert.deepEqual(await goodIds(sessions), GOOD)
      // What was listed before stays while the agent fails again.
      broken = true
      assert.deepEqual(await goodIds(sessions), GOOD)
    })
  }

  test("a transcript that can be opened again gets its title", async t => {
    const { claude, open, lock, warned } = computer(t)
    lock(claude)
    const sessions = open()
    const title = async () => (await sessions.list()).sessions.find(session => session.id === `claude:${CLAUDE_ID}`).title
    assert.equal(await title(), null)
    assert.equal(warned.length, 1)
    chmodSync(claude, 0o600)
    assert.equal(await title(), "Count the files in the demo folder")
    assert.equal(warned.length, 1)
  })

  test("a locked Antigravity conversation gets its title after access returns", async t => {
    const { conversation, lock, open, warned } = computer(t)
    lock(conversation.path)
    const sessions = open()
    const title = async () => (await sessions.list()).sessions.find(session => session.id === `antigravity:${ANTIGRAVITY_ID}`).title
    assert.equal(await title(), null)
    assert.equal(warned[0]?.count, 1)
    chmodSync(conversation.path, 0o600)
    assert.equal(await title(), "Which tests are slow?")
  })

  for (const kind of ["accounts", "registrations", "registration files"]) {
    test(`locked Claude ${kind} leave other sessions listed`, async t => {
      const { where, env, claude, lock, open } = computer(t)
      const home = join(where.home, ".claude")
      const project = join(home, "projects", "demo")
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, `${BAD_ID}.jsonl`), readFileSync(claude, "utf8").replaceAll(CLAUDE_ID, BAD_ID))
      mkdirSync(join(home, "sessions"))
      const registration = join(home, "sessions", "123.json")
      writeFileSync(registration, "{}")
      lock(kind === "accounts" ? join(claudePool(where.home, env), "claude") : kind === "registrations" ? dirname(registration) : registration)
      const { sessions } = await open().list()
      assert.equal(sessions.find(s => s.id === `claude:${BAD_ID}`)?.send, null)
      assert.equal(sessions.find(s => s.tool === "codex")?.send?.via, "codex")
    })
  }

  test("locked T3 metadata keeps known mappings and blocks unknown routing", async t => {
    const { where, open, lock } = computer(t)
    const listed = open()
    const id = `claude:${CLAUDE_ID}`
    await listed.list()
    lock(join(where.home, ".t3", "userdata"))
    await listed.list()
    assert.equal((await listed.entry(id)).t3?.threadId, "thread-1")
    const started = open()
    assert.deepEqual(await goodIds(started), GOOD)
    for (const options of [{}, { ids: GOOD }]) {
      assert.equal((await started.list(options)).sessions.find(s => s.tool === "codex").send, null)
    }
    await assert.rejects(started.entry(id), { code: "EACCES" })
  })

  test("the T3 database", async t => {
    const { where, open, warned } = computer(t)
    const database = join(where.home, ".t3", "userdata", "statev2.sqlite")
    const good = readFileSync(database)
    const id = `claude:${CLAUDE_ID}`
    const thread = async sessions => (await sessions.list()).sessions.find(session => session.id === id).t3?.threadId
    const listed = open()
    assert.equal(await thread(listed), "thread-1")
    writeFileSync(database, "not a database ".repeat(400))
    assert.deepEqual(await goodIds(listed), GOOD)
    assert.equal(await thread(listed), "thread-1")
    assert.equal(warned.at(-1).event, "sessions_refresh_failed")

    // Without a thread seen before, a message must not reach Claude behind T3's back.
    const started = open()
    assert.deepEqual(await goodIds(started), GOOD)
    assert.equal((await started.list({ ids: GOOD })).sessions.length, GOOD.length)
    await assert.rejects(started.entry(id), /not a database/)
    writeFileSync(database, good)
    assert.equal((await started.entry(id)).t3.threadId, "thread-1")
    assert.equal(await thread(started), "thread-1")
  })
})
