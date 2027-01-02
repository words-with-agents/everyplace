import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { createSpanRecorder } from "fleetlink/trace"
// @ts-expect-error plain JavaScript package
import { agentFiles } from "../cli/src/agent-files.mjs"
// @ts-expect-error plain JavaScript package
import { createSessions, sessionSources } from "../cli/src/link-sessions.mjs"

setFlagsFromString("--expose-gc")
const gc: () => void = runInNewContext("gc")

const MiB = 2 ** 20
const FILES = 8

async function heap() {
  await new Promise(setImmediate)
  for (let i = 0; i < 4; i++) gc()
  return process.memoryUsage().heapUsed
}

function temporaryHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "retained-text-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/** Sessions over one Claude transcript per id, each holding `contents` as its user messages. */
function claudeSessions(t: TestContext, contents: (id: string) => unknown[]) {
  const home = temporaryHome(t)
  const folder = join(home, ".claude", "projects", "demo")
  mkdirSync(folder, { recursive: true })
  const ids = Array.from({ length: FILES }, (_, i) => `0199abcd-1111-4111-8111-${String(i).padStart(12, "0")}`)
  for (const id of ids) {
    writeFileSync(join(folder, `${id}.jsonl`), contents(id).map((content, i) => JSON.stringify({
      sessionId: id, cwd: "/work", type: "user", uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null,
      timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content },
    }) + "\n").join(""))
  }
  const { claude } = sessionSources({ HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") }, { home })
  const sessions = createSessions({
    sources: { claude }, events: { append() {}, head: () => 0 }, recorder: createSpanRecorder({ sink() {} }),
    logger: console, t3Dir: join(home, ".t3"), sendable: () => null, pollMs: 60_000,
  })
  t.after(() => sessions.close())
  return { ids, sessions }
}

test("a closed session keeps its short previews without the tool results they came from", async t => {
  // The cut falls inside the emoji, so the preview ends in half of its surrogate pair.
  const result = "a".repeat(498) + "\u{1F600}" + "b".repeat(MiB)
  const { ids, sessions } = claudeSessions(t, () => ["List the folder", [{ type: "tool_result", tool_use_id: "tool", content: result }]])
  await sessions.list()
  const before = await heap()
  const previews: string[] = []
  for (const id of ids) {
    const topic = `session:claude:${id}`
    sessions.retain(topic)
    previews.push((await sessions.snapshot(topic, {})).data.messages.at(-1).results[0].text)
    sessions.release(topic)
  }
  // Measured before anything compares the previews: that can flatten them and free the results.
  const retained = await heap() - before
  assert.ok(retained < 2 * MiB, `${retained} bytes retained`)
  assert.deepEqual(previews, ids.map(() => "a".repeat(498) + "\ud83d…"))
})

test("a listed title does not keep a long first prompt without spaces in memory", async t => {
  const { sessions } = claudeSessions(t, () => ["漢".repeat(MiB)])
  const before = await heap()
  const listed = (await sessions.list()).sessions
  const retained = await heap() - before
  assert.ok(retained < 2 * MiB, `${retained} bytes retained`)
  assert.deepEqual(listed.map((session: { title: string }) => session.title), Array(FILES).fill("漢".repeat(80)))
})

test("a shared memory index keeps only its first 25 KB in memory and still screens the whole file", async t => {
  const home = temporaryHome(t)
  const write = (project: number, text: string) => {
    const folder = join(home, ".claude", "projects", `p${project}`, "memory")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "MEMORY.md"), text)
  }
  const limit = 25 * 1024
  const kept = "n".repeat(limit - 1)
  for (let i = 0; i < FILES; i++) write(i, kept + "\u{1F600}" + "normal notes\n".repeat(MiB / 13))
  await new Promise(resolve => setTimeout(resolve, 80)) // a file changed in the current tick is not cached
  const read = () => agentFiles({ home, env: {}, share: true })[0].memory.indexes as { text?: string, truncated?: boolean, withheld?: boolean }[]
  const before = await heap()
  const first = read()
  const retained = await heap() - before
  assert.ok(retained < 2 * MiB, `${retained} bytes retained`)
  assert.equal(first[0]!.text, kept + "\ud83d")
  assert.equal(first[0]!.truncated, true)
  assert.deepEqual(read(), first, "a cached read reports the same")

  write(0, kept + "\n".repeat(MiB) + "token: ghp_" + "a1B2".repeat(9) + "\n")
  const [secret] = read()
  assert.equal(secret!.withheld, true)
  assert.equal(secret!.text, undefined)
})
