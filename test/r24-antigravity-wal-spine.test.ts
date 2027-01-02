import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
// @ts-expect-error plain JavaScript package
import { antigravitySource, readAntigravityHead } from "../cli/src/antigravity-sessions.mjs"
// @ts-expect-error plain JavaScript fixtures
import { ANTIGRAVITY_SCHEMA, antigravityStep, proto } from "./link-fixtures.mjs"

const AUTO_VACUUM = ["NONE", "FULL", "INCREMENTAL"]

function conversation(t: TestContext, { autoVacuum = "NONE", pageSize = 4096, steps = 200, stepBytes = 1200, metadataRows = 200, schema = ANTIGRAVITY_SCHEMA } = {}) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-ag-spine-"))
  mkdirSync(join(root, "conversations"))
  const path = join(root, "conversations", "c.db")
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(`PRAGMA page_size = ${pageSize}; PRAGMA auto_vacuum = ${autoVacuum}; PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; ${schema}`)
  const insert = db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
  const one = (sql: string, ...values: number[]) => db.prepare(sql).get(...values) as Record<string, any>
  const payload = (size: number) => antigravityStep(1, { reply: "x".repeat(Math.max(1, size)) })
  const add = (size = stepBytes, status = 3) => {
    const [type, bytes] = payload(size)
    return Number(insert.run(type, status, bytes).lastInsertRowid)
  }
  const metadata = (size = stepBytes) => db.prepare("INSERT INTO gen_metadata (data, size) VALUES (zeroblob(?), ?)").run(size, size)
  const transaction = (work: () => void) => {
    db.exec("BEGIN")
    work()
    db.exec("COMMIT")
  }
  const edit = (idx: number) => {
    const bytes = Buffer.from(one("SELECT step_payload AS bytes FROM steps WHERE idx = ?", idx).bytes)
    bytes[bytes.length - 1]! ^= 1
    db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(bytes, idx)
  }
  const pagesOf = (name: string) => new Set(db.prepare("SELECT pageno FROM dbstat WHERE name = ?").all(name).map(row => row.pageno))
  transaction(() => {
    for (let i = 0; i < steps; i++) add()
    for (let i = 0; i < metadataRows; i++) metadata()
  })
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  return { root, path, db, one, payload, add, metadata, transaction, edit, pagesOf }
}

/** A long-lived reader whose every answer must equal the one of a reader with no cache. `full` tells whether it checked the whole conversation. */
async function follower(t: TestContext, { root, path }: { root: string, path: string }) {
  const source = antigravitySource(root)
  let { position } = await source.resume(path, { from: "end" })
  const queries: string[] = []
  const prepare = DatabaseSync.prototype.prepare
  const watched = async <T>(read: () => Promise<T>) => {
    queries.length = 0
    const spy = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      queries.push(sql)
      return prepare.call(this, sql)
    })
    try {
      return { result: await read(), full: queries.some(sql => sql.includes("COUNT(*) AS cnt")) }
    } finally {
      spy.mock.restore()
    }
  }
  return {
    async resume(label = "resume") {
      const { result, full } = await watched(() => source.resume(path, { position }))
      assert.deepEqual(result, await antigravitySource(root).resume(path, { position }), label)
      position = result.position
      return { ...result, full }
    },
    async tail(label = "tail", limit = 7) {
      const { result, full } = await watched(() => source.tail(path, limit))
      assert.deepEqual(result, await antigravitySource(root).tail(path, limit), label)
      return { ...result, full }
    },
  }
}

for (const autoVacuum of AUTO_VACUUM) {
  test(`appends with metadata skip the full check with auto_vacuum ${autoVacuum}`, async t => {
    const chat = conversation(t, { autoVacuum })
    for (const method of ["resume", "tail"] as const) {
      // A file written less than 20 ms ago does not count as settled.
      await delay(30)
      const reader = await follower(t, chat)
      await reader.tail()
      for (let i = 0; i < 24; i++) {
        chat.add()
        chat.metadata(i % 5 === 0 ? 9000 : 700)
        chat.db.exec("INSERT INTO executor_metadata (data) VALUES (zeroblob(500))")
        const { full, messages } = await reader[method](`${method} ${i}`)
        assert.equal(full, false, `${method} ${i} checked the whole conversation`)
        if (method === "resume") assert.equal(messages.length, 1)
      }
      // A step that is written in place while it streams.
      const streaming = chat.add(50, 2)
      assert.equal((await reader[method]()).full, false)
      for (const size of [200, 400, 600]) {
        chat.db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(chat.payload(size)[1], streaming)
        await reader[method](`${method} at ${size} bytes`)
      }
      chat.db.prepare("UPDATE steps SET status = 3 WHERE idx = ?").run(streaming)
      const { messages } = await reader[method]()
      assert.equal((messages.at(-1)!.blocks[0] as { text: string }).text.length, 600)
    }
  })
}

test("the first read does not visit the metadata", async t => {
  const chat = conversation(t)
  await delay(30)
  const names: unknown[] = []
  const prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql)
    if (!sql.includes("dbstat")) return statement
    const iterate = statement.iterate.bind(statement) as (...values: unknown[]) => any
    statement.iterate = ((...values: unknown[]) => {
      names.push(...values)
      return iterate(...values)
    }) as typeof statement.iterate
    return statement
  })
  const source = antigravitySource(chat.root)
  const { position } = await source.resume(chat.path, { from: "end" })
  assert.deepEqual(names, ["steps"])
  chat.add()
  chat.metadata()
  await source.resume(chat.path, { position })
  assert.deepEqual(names.slice(1).sort(), ["executor_metadata", "gen_metadata", "idx_steps_status", "idx_steps_step_type"])
})

test("WITHOUT ROWID steps always get a full check because internal pages hold rows", async t => {
  const schema = ANTIGRAVITY_SCHEMA.replace("PRIMARY KEY (idx));", "PRIMARY KEY (idx)) WITHOUT ROWID;")
  const chat = conversation(t, { schema, steps: 0, stepBytes: 300 })
  const insert = chat.db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)")
  for (let i = 1; i <= 100; i++) insert.run(i, ...chat.payload(300))
  const reader = await follower(t, chat)
  insert.run(101, ...chat.payload(300))
  assert.equal((await reader.resume()).full, true)
  chat.edit(1)
  assert.equal((await reader.resume()).restarted, true)
})

test("an edit to an earlier step restarts the conversation", async t => {
  const chat = conversation(t)
  const reader = await follower(t, chat)
  for (const idx of [1, 90, 190]) {
    chat.add()
    chat.metadata()
    assert.equal((await reader.resume()).restarted, false)
    chat.edit(idx)
    chat.metadata()
    assert.equal((await reader.resume(`edit ${idx}`)).restarted, true)
  }
})

test("an edit to a step on a page that metadata used before restarts the conversation", async t => {
  // One conversation per edit: a restart makes the reader learn the pages again.
  for (let offset = 1; offset < 30; offset += 3) {
    const chat = conversation(t)
    const reader = await follower(t, chat)
    // Two readings so the reader already follows the metadata pages.
    for (let i = 0; i < 2; i++) {
      chat.add()
      chat.metadata()
      await reader.resume()
    }
    const metadataPages = chat.pagesOf("gen_metadata")
    const last = chat.one("SELECT MAX(idx) AS m FROM steps").m as number
    const free = chat.one("PRAGMA freelist_count").freelist_count
    chat.transaction(() => {
      chat.db.exec("DELETE FROM gen_metadata WHERE idx BETWEEN 60 AND 80")
      for (let i = 0; i < 40; i++) chat.add()
    })
    // The freelist count does not show it: every page was freed and reused in one transaction.
    assert.equal(chat.one("PRAGMA freelist_count").freelist_count, free)
    const reused = [...chat.pagesOf("steps")].filter(page => metadataPages.has(page))
    assert.ok(reused.length > 2, `steps reused ${reused.length} metadata pages`)
    assert.equal((await reader.resume()).messages.length, 40)
    chat.edit(last + offset)
    assert.equal((await reader.resume(`edit ${offset}`)).restarted, true, `edit ${offset}`)
  }
})

test("removing the earlier steps restarts the conversation when metadata takes their pages in the same transaction", async t => {
  const chat = conversation(t, { steps: 40, stepBytes: 1500 })
  for (const size of [300, 300, 300]) chat.add(size)
  const reader = await follower(t, chat)
  chat.metadata()
  await reader.resume()
  const cells = Number(chat.one("SELECT ncell FROM dbstat WHERE name = 'steps' AND pagetype = 'leaf' ORDER BY name DESC, path DESC LIMIT 1").ncell)
  const { freelist_count: free } = chat.one("PRAGMA freelist_count")
  const kept = chat.db.prepare("SELECT * FROM steps ORDER BY idx DESC LIMIT ?").all(cells).reverse() as Record<string, any>[]
  chat.transaction(() => {
    chat.db.exec("DELETE FROM steps")
    for (const row of kept) chat.db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(row.idx, row.step_type, row.status, row.step_payload)
    while (chat.one("PRAGMA freelist_count").freelist_count > free) chat.metadata(3000)
  })
  assert.equal(chat.one("PRAGMA freelist_count").freelist_count, free)
  const { restarted, messages } = await reader.resume()
  assert.equal(restarted, true)
  assert.equal(messages.length, kept.length)
})

test("checkpoints, VACUUM and schema changes take the full check once", async t => {
  const chat = conversation(t, { autoVacuum: "INCREMENTAL" })
  const reader = await follower(t, chat)
  for (const change of ["PRAGMA wal_checkpoint(TRUNCATE)", "VACUUM", "DROP INDEX idx_steps_status; CREATE INDEX idx_steps_status ON steps (status)", "ANALYZE"]) {
    chat.add()
    await reader.resume()
    chat.db.exec(change)
    chat.add()
    assert.equal((await reader.resume(change)).full, true, change)
    chat.add()
    chat.metadata()
    assert.equal((await reader.resume(change)).full, false, `after ${change}`)
  }
})

for (const method of ["resume", "tail"] as const) {
  test(`${method} follows appends while SQLite reuses a checkpointed WAL`, async t => {
    const chat = conversation(t)
    for (let i = 0; i < 50; i++) chat.add()
    const reader = await follower(t, chat)
    assert.equal(chat.one("PRAGMA wal_checkpoint(RESTART)").busy, 0)
    chat.add()
    assert.equal((await reader[method]()).full, true)
    for (let i = 0; i < 5; i++) {
      chat.add()
      chat.metadata()
      assert.equal((await reader[method]()).full, false)
    }
    chat.edit(1)
    assert.equal((await reader[method]()).full, true)
  })
}

test("random writes give the same answers as a reader with no cache", async t => {
  let state = 24
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 2 ** 32 * n)
  }
  let fast = 0
  for (let world = 0; world < 24; world++) {
    const pageSize = [512, 1024, 4096][world % 3]!
    const unit = Math.floor(pageSize * 0.3)
    const chat = conversation(t, { pageSize, autoVacuum: AUTO_VACUUM[random(3)]!, steps: 60, stepBytes: unit, metadataRows: 120 })
    const reader = await follower(t, chat)
    const size = () => random(4) ? random(unit * 2) : random(pageSize * 3)
    const anyStep = () => chat.one("SELECT idx FROM steps ORDER BY idx LIMIT 1 OFFSET ?", random(chat.one("SELECT COUNT(*) AS n FROM steps").n)).idx as number
    const addSome = () => { for (let i = random(20); i >= 0; i--) chat.add(random(unit * 2)) }
    const freeMetadata = () => {
      const from = random(chat.one("SELECT COALESCE(MAX(idx), 1) AS m FROM gen_metadata").m)
      chat.db.prepare("DELETE FROM gen_metadata WHERE idx BETWEEN ? AND ?").run(from, from + random(25))
    }
    const freeSteps = () => {
      const from = anyStep()
      chat.db.prepare("DELETE FROM steps WHERE idx BETWEEN ? AND ?").run(from, from + random(6))
    }
    const append = () => { chat.add(size()) }
    const reuse = () => chat.transaction(() => { freeMetadata(); addSome() })
    const writes: Array<() => void> = [
      append, append, append, append, append, append,
      reuse, reuse, reuse,
      () => { chat.metadata(size()) },
      () => { chat.metadata(size()) },
      () => { chat.edit(anyStep()) },
      () => { chat.edit(anyStep()) },
      () => chat.transaction(() => { freeMetadata(); addSome(); chat.edit(anyStep()) }),
      () => chat.transaction(() => { freeSteps(); for (let i = 0; i < 6; i++) chat.metadata(size()); addSome() }),
      () => { chat.db.prepare("UPDATE gen_metadata SET data = zeroblob(?) WHERE idx = ?").run(size(), random(120)) },
      () => { chat.add(size(), 2) },
      () => { chat.db.exec("UPDATE steps SET status = 3 WHERE status = 2") },
      () => { chat.db.exec("PRAGMA incremental_vacuum(5)") },
      () => { if (random(3) === 0) chat.db.exec("VACUUM") },
      () => { chat.db.exec("PRAGMA wal_checkpoint(TRUNCATE)") },
    ]
    for (let step = 0; step < 50; step++) {
      const write = random(writes.length)
      writes[write]!()
      const { full } = await reader[random(4) ? "resume" : "tail"](`world ${world}, step ${step}, write ${write}`)
      if (!full) fast++
    }
  }
  assert.ok(fast > 200, `only ${fast} reads skipped the full check`)
})

type Step = [type: number, status: number, payload: Uint8Array | null]
type Message = { role: string, blocks: { type: string, text?: string }[] }

const DAY = 86_400_000
const finished = ([type, payload]: [number, Uint8Array]): Step => [type, 3, payload]
const prompt = (text: string, seconds = 0) => finished(antigravityStep(seconds, { prompt: text }))
const texts = (messages: Message[]) => messages.map(message => message.blocks[0]!.text)

function mixed(t: TestContext, steps: Step[]) {
  const chat = conversation(t, { steps: 0, metadataRows: 20 })
  const insert = chat.db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
  const append = (...rows: Step[]) => chat.transaction(() => {
    for (const row of rows) insert.run(...row)
  })
  append(...steps)
  chat.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  /** A reader that stays open blocks the checkpoint. */
  const released = (label: string) => assert.equal(chat.one("PRAGMA wal_checkpoint(TRUNCATE)").busy, 0, label)
  return { ...chat, append, released }
}

/** Every way to read a conversation returns its own slice of `expected`. */
async function readsAs(chat: ReturnType<typeof mixed>, expected: string[], source = antigravitySource(chat.root)) {
  const { messages, position } = await antigravitySource(chat.root).resume(chat.path)
  assert.deepEqual(texts(messages), expected)
  assert.deepEqual(await Array.fromAsync(source.read({ sessionId: "c" })), messages)
  for (const limit of [1, 2, 3, 50]) {
    const skipped: Error[] = []
    assert.deepEqual(readAntigravityHead(chat.path, { limit, skipped }), messages.slice(0, limit), `head ${limit}`)
    assert.deepEqual(skipped, [])
    assert.deepEqual(await source.tail(chat.path, limit), { messages: messages.slice(-limit), total: messages.length, position }, `tail ${limit}`)
  }
  for await (const first of source.read({ sessionId: "c" })) {
    assert.deepEqual(first, messages[0])
    break
  }
  chat.released("a read left its connection open")
}

/** Messages between steps that are not messages, empty payloads and tool results larger than a page. */
const mixedSteps = (): Step[] => Array.from({ length: 40 }, (_, i): Step[] => [
  prompt(`prompt ${i}`, i * 4),
  [77, 3, Buffer.alloc(9000, 1)],
  finished(antigravityStep(i * 4 + 1, { reply: `reply ${i}`, calls: [["c", "run_command", "{}"]] })),
  [132, i % 2 ? 3 : 7, antigravityStep(i * 4 + 2, { result: ["c", `result ${i} ${"x".repeat(i === 3 ? 2_000_000 : 6000)}`] })[1]],
  [14, 3, null],
  [15, 3, Buffer.alloc(0)],
  [101, 3, proto([[5, [[1, [[1, 1_700_000_000 + i]]]]], [114, [[1, `system ${i}`]]]])],
]).flat()

const mixedTexts = () => Array.from({ length: 40 }, (_, i) =>
  [`prompt ${i}`, `reply ${i}`, `result ${i} ${"x".repeat(i === 3 ? 2_000_000 : 6000)}`, `system ${i}`]).flat()

test("no read sorts steps or loads all their payloads at once, with the indexes that the Antigravity CLI creates", async t => {
  const chat = mixed(t, mixedSteps())
  await delay(30)
  const queries = new Set<string>()
  const eagerReads: string[] = []
  const prepare = DatabaseSync.prototype.prepare
  const spy = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (/\bFROM steps\b/.test(sql)) queries.add(sql)
    const statement = prepare.call(this, sql)
    if (/step_payload AS payload FROM steps/i.test(sql)) {
      const all = statement.all.bind(statement)
      t.mock.method(statement, "all", (...args: Parameters<typeof all>) => {
        eagerReads.push(sql)
        return all(...args)
      })
    }
    return statement
  })
  const source = antigravitySource(chat.root)
  const everyRead = async () => {
    readAntigravityHead(chat.path)
    await Array.fromAsync(source.read({ sessionId: "c" }))
    const { position } = await antigravitySource(chat.root).resume(chat.path, { from: "end" })
    for (const limit of [1, 2]) await source.tail(chat.path, limit)
    for (const from of [undefined, "v3::0:0:0:0:0:00000000", position]) await antigravitySource(chat.root).resume(chat.path, { position: from })
    chat.append(prompt("more"))
    await antigravitySource(chat.root).resume(chat.path, { position })
    await source.tail(chat.path, 2)
  }
  await everyRead()
  chat.append([77, 2, null])
  await everyRead()
  spy.mock.restore()
  assert.deepEqual(eagerReads, [])

  const plans = new Map([...queries].map(sql => [sql, chat.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail))]))
  for (const [sql, plan] of plans) assert.ok(!plan.some(step => /TEMP B-TREE|MULTI-INDEX/.test(step)), `${sql}\n${plan.join("\n")}`)
  // The lists of steps come from the indexes alone.
  const lists = [...plans.values()].filter(plan => plan.some(step => step.startsWith("MERGE")))
  assert.equal(lists.length, 2)
  for (const step of lists.flat().filter(step => /^(SCAN|SEARCH)/.test(step))) assert.match(step, /^SEARCH steps USING COVERING INDEX/)
})

test("the head, the tail and the whole conversation agree around skipped, large and unfinished steps", async t => {
  const chat = mixed(t, mixedSteps())
  await delay(30)
  const source = antigravitySource(chat.root)
  const expected = mixedTexts()
  await readsAs(chat, expected, source)

  chat.append([77, 3, null], prompt("appended"), finished(antigravityStep(1, { reply: "answered" })))
  await readsAs(chat, [...expected, "appended", "answered"], source)

  // Nothing after an unfinished step is read, whatever its type.
  chat.append([77, 2, null], prompt("later"))
  await readsAs(chat, [...expected, "appended", "answered"], source)
  chat.db.exec("UPDATE steps SET status = 3 WHERE status = 2")
  await readsAs(chat, [...expected, "appended", "answered", "later"], source)
})

test("a step with a time that no Date can hold is skipped and the messages around it stay", async t => {
  const LAST_SECOND = 100_000_000 * DAY / 1000
  const body: [number, unknown][] = [
    [14, [19, [[2, "bad"]]]],
    [15, [20, [[1, "bad"]]]],
    [101, [114, [[1, "bad"]]]],
    [132, [140, [[2, [[1, "bad"]]]]]],
  ]
  const at = (time: [number, number][]) => body.map(([type, field]): Step =>
    [type, 3, proto([[5, [[1, time], [4, [[1, "c"]]]]], field])])
  const bad = [
    ...at([[1, LAST_SECOND + 1]]),
    ...at([[1, LAST_SECOND], [2, 1_000_000]]),
    ...at([[1, 2 ** 60]]),
  ]
  const last: Step = [14, 3, proto([[5, [[1, [[1, LAST_SECOND]]]]], [19, [[2, "last moment"]]]])]
  const chat = mixed(t, [prompt("before"), ...bad, prompt("between"), last, ...bad])
  await delay(30)
  const source = antigravitySource(chat.root)
  await readsAs(chat, ["before", "between", "last moment"], source)

  const { position } = await source.tail(chat.path)
  chat.append(...bad, prompt("after"), ...bad)
  const resumed = await source.resume(chat.path, { position })
  assert.equal(resumed.restarted, false)
  assert.deepEqual(texts(resumed.messages), ["after"])
  const tail = await source.tail(chat.path)
  assert.deepEqual([tail.total, tail.position], [4, resumed.position])
  await readsAs(chat, ["before", "between", "last moment", "after"], source)
})
