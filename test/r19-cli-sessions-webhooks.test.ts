import assert from "node:assert/strict"
import fsSync, { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { createSpanRecorder } from "fleetlink/trace"
// @ts-expect-error plain JavaScript package
import { createSessions, sessionSources } from "../cli/src/link-sessions.mjs"
// @ts-expect-error plain JavaScript package
import { execute, runners } from "../cli/src/webhooks.mjs"
// @ts-expect-error plain JavaScript fixtures
import { CLAUDE_ID, CODEX_ID, fixtures } from "./link-fixtures.mjs"

const id = `claude:${CLAUDE_ID}`

async function setup(t: TestContext, old = false) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-session-reads-"))
  const files = fixtures(root)
  const { env, where, claude, codex } = files
  if (old) for (const path of [claude, codex]) utimesSync(path, 1, 1)
  const sessions = createSessions({
    sources: sessionSources(env, where), events: { append() {} }, recorder: createSpanRecorder({ sink() {} }),
    logger: console, t3Dir: join(where.home, ".t3"), sendable: () => null, pollMs: 60_000,
  })
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    sessions.close()
    rmSync(root, { recursive: true, force: true })
  })
  await sessions.list()
  return { ...files, sessions }
}

test("missing ids refresh each provider once per list, preserving duplicates and validating old hits", async t => {
  const { sessions, claude, codex } = await setup(t, true)
  // A listing stats synchronously in batches, a lookup of one id asynchronously.
  const stats = [t.mock.method(fs, "stat"), t.mock.method(fsSync, "statSync")]
  syncBuiltinESMExports()
  const probes = (path: string) => stats.flatMap(stat => stat.mock.calls as { arguments: unknown[] }[]).filter(call => call.arguments[0] === path).length
  const other = `codex:${CODEX_ID}`
  const misses = Array.from({ length: 30 }, (_, i) => `${i % 2 ? "claude" : "codex"}:missing-${i}`)
  const list = async () => (await sessions.list({ ids: [id, ...misses, other, id, ...misses.slice(0, 2)] })).sessions.map((s: { id: string }) => s.id)
  assert.deepEqual(await list(), [id, other, id])
  for (const path of [claude, codex]) {
    assert.equal(probes(dirname(path)), 1)
    assert.equal(probes(path), 1)
  }

  for (const [path, native, next] of [[claude, CLAUDE_ID, "missing-1"], [codex, CODEX_ID, "missing-0"]]) {
    writeFileSync(path.replace(native, next), readFileSync(path, "utf8").replaceAll(native, next))
    rmSync(path)
  }
  assert.deepEqual(await list(), [misses[0], misses[1], misses[0], misses[1]])
  for (const path of [claude, codex]) assert.equal(probes(dirname(path)), 2)
})

test("simultaneous cold reads share only identical limits and return independent nested messages", async t => {
  const { sessions } = await setup(t)
  const opens = t.mock.method(fs, "open")
  syncBuiltinESMExports()
  const [first, second, last] = await Promise.all([4, 4, 1].map(limit => sessions.tail({ id, limit })))
  assert.equal(opens.mock.callCount(), 2)
  assert.deepEqual(first, second)
  assert.deepEqual(last.messages, first.messages.slice(-1))
  assert.equal(last.total, 4)
  first.messages[1].tools[0].name = "changed"
  second.messages.pop()
  assert.equal(second.messages[1].tools[0].name, "Bash")
  assert.equal(first.messages.length, 4)
})

test("a replacement with the same size and mtime gets its own read while the old file is still open", async t => {
  const { sessions, claude } = await setup(t)
  utimesSync(claude, 1, 1)
  const opened = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const open = fs.open
  t.mock.method(fs, "open").mock.mockImplementationOnce(async () => {
    const handle = await open(claude, "r")
    opened.resolve()
    await resume.promise
    return handle
  })
  syncBuiltinESMExports()
  const first = sessions.tail({ id })
  await opened.promise
  const replacement = claude + ".new"
  writeFileSync(replacement, readFileSync(claude, "utf8").replace("3 files.", "4 files."))
  utimesSync(replacement, 1, 1)
  renameSync(replacement, claude)
  try {
    assert.equal((await sessions.tail({ id })).messages.at(-1).text, "There are 4 files.")
  } finally {
    resume.resolve()
  }
  assert.equal((await first).messages.at(-1).text, "There are 3 files.")
})

test("a failed shared read rejects every caller and the same file version can be retried", async t => {
  const { sessions, claude } = await setup(t)
  // Resolve both initial stats in the same turn, before the first open rejects.
  t.mock.method(fs, "stat", async () => statSync(claude, { bigint: true }))
  const opens = t.mock.method(fs, "open")
  opens.mock.mockImplementationOnce(async () => { throw new Error("read failed") })
  syncBuiltinESMExports()
  await Promise.all([sessions.tail({ id }), sessions.tail({ id })].map(read => assert.rejects(read, /read failed/)))
  assert.equal(opens.mock.callCount(), 1)
  assert.equal((await sessions.tail({ id })).total, 4)
})

test("returning true stops line delivery mid-chunk and at EOF but drains and captures both pipes", async () => {
  const script = `
    process.stdout.write("found\\nsecond\\n" + "x".repeat(4 * 1024 * 1024), () => {
      process.stderr.write("failure\\n" + "y".repeat(4 * 1024 * 1024))
      process.exitCode = 7
    })
  `
  const lines: string[] = []
  const result = await execute(process.execPath, ["-e", script], {
    input: "",
    onLine: (_name: string, line: string) => {
      lines.push(line)
      return line === "found"
    },
  })
  assert.deepEqual(lines, ["found"])
  assert.equal(result.code, 7)
  assert.ok(result.stdout.startsWith("found\nsecond\nxxx"))
  assert.ok(result.stderr.startsWith("failure\nyyy"))
  assert.ok(result.stdout.length < 2 * 1024 * 1024 && result.stderr.length < 2 * 1024 * 1024)
})

test("Codex keeps the first valid split id and the exit error after a large line, or finishes without an id", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-codex-lines-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ids: string[] = []
  const run = (script: string) => {
    writeFileSync(join(root, "codex"), `#!${process.execPath}\n${script}`, { mode: 0o755 })
    return runners.codex({}, { cwd: root, env: { PATH: root }, input: "", started: (value: string) => ids.push(value) })
  }
  const invalid = `
    console.log("invalid JSON")
    console.log('{"type":"thread.started","thread_id":" "}')
    console.error('{"type":"thread.started","thread_id":"ignored"}')
  `
  assert.deepEqual(await run(invalid), { status: "finished", sessionId: undefined })
  assert.deepEqual(ids, [])
  const result = await run(`
    console.log('{"type":"thread.started","thread_id":null}')
    process.stdout.write('{"type":"thread.started","thread_id":"cx_')
    setTimeout(() => {
      console.log('split"}')
      console.log('{"type":"thread.started","thread_id":"duplicate"}')
      console.log("x".repeat(4 * 1024 * 1024))
      console.error("runner failed")
      process.exitCode = 1
    }, 20)
  `)
  assert.deepEqual(ids, ["cx_split"])
  assert.deepEqual(result, { status: "failed", sessionId: "cx_split", detail: "runner failed" })
})
