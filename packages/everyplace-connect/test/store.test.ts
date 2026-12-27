import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { createConnectApp } from "../src/app.ts"
import { FeedResponseSchema } from "../src/protocol.ts"
import { matches, memoryStore, type Match, type Notice, type NoticeRow } from "../src/store.ts"

function makeRow(id: string, overrides: Partial<NoticeRow> = {}): NoticeRow {
  return {
    id,
    owner: "ada",
    kind: "comment",
    dropId: "drop-1",
    version: 1,
    session: "session-1",
    status: "sent",
    createdAt: 1_000,
    declined: [],
    ...overrides,
  }
}

test("memoryStore dedupes ids and returns notices in ascending seq order", async () => {
  const store = memoryStore()
  const a = await store.insert(makeRow("a", { dropId: "d1" }))
  const b = await store.insert(makeRow("b", { dropId: "d2" }))
  const c = await store.insert(makeRow("c", { dropId: "d3" }))
  assert.ok(a && b && c)
  assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3])

  assert.deepEqual((await store.find("ada", { ids: [] })).map((n) => n.id), [])
  assert.deepEqual((await store.find("ada", { ids: ["b"] })).map((n) => n.id), ["b"])
  assert.deepEqual((await store.find("ada", { ids: ["c", "a", "c", "missing", "b", "a"] })).map((n) => n.id), ["a", "b", "c"])
  assert.deepEqual((await store.find("bob", { ids: ["c", "a"] })).map((n) => n.id), [])

  const updated = await store.update("ada", { ids: ["c", "a", "c"] }, { via: "mac" })
  assert.deepEqual(updated.map((n) => n.id), ["a", "c"])
  assert.deepEqual(updated.map((n) => n.seq), [1, 3])
})

test("memoryStore secondary indexes match linear scan across owner, dropId, messageId and unless", async () => {
  const store = memoryStore()
  const inserted: Notice[] = []
  const specs: NoticeRow[] = [
    makeRow("n1", { owner: "ada", dropId: "d1", messageId: "m1", kind: "comment" }),
    makeRow("n2", { owner: "ada", dropId: "d1", messageId: "m2", kind: "comment" }),
    makeRow("n3", { owner: "ada", dropId: "d2", messageId: "m1", kind: "decision", questionId: "q1" }),
    makeRow("n4", { owner: "bob", dropId: "d1", messageId: "m1", kind: "comment" }),
    makeRow("n5", { owner: "bob", dropId: "d2", session: null, kind: "start" }),
  ]
  for (const row of specs) {
    const stored = await store.insert(row)
    assert.ok(stored)
    inserted.push(stored)
  }

  // unless uses early-exit indexed checks and preserves owner scoping.
  assert.equal(await store.insert(makeRow("dup-msg", { owner: "ada", messageId: "m1" }), [{ messageId: "m1" }]), null)
  assert.equal(await store.insert(makeRow("dup-drop", { owner: "ada", dropId: "d1" }), [{ dropId: "d1", status: ["sent"] }]), null)
  const bobMsg2 = await store.insert(makeRow("n6", { owner: "bob", dropId: "d3", messageId: "m2" }), [{ messageId: "m2" }])
  assert.ok(bobMsg2)
  inserted.push(bobMsg2)

  const queries: Array<[string | null, Match]> = [
    ["ada", { messageId: "m1" }],
    ["bob", { messageId: "m1" }],
    [null, { messageId: "m1" }],
    ["ada", { dropId: "d1" }],
    ["bob", { dropId: "d1" }],
    [null, { dropId: "d1" }],
    ["ada", { dropId: "missing" }],
    ["ada", {}],
    ["bob", { kinds: ["start"] }],
    ["nobody", {}],
    [null, { ids: ["n6", "n1", "n4", "n1"] }],
    ["ada", { ids: ["n4", "n1"] }],
  ]
  for (const [owner, match] of queries) {
    const expected = inserted.filter((n) => (owner === null || n.owner === owner) && matches(n, match))
    const actual = await store.find(owner, match)
    assert.deepEqual(actual, expected)
  }
})

test("memoryStore clones isolate declined and projects mutations and honor undefined vs null patches", async () => {
  const store = memoryStore()
  const inputDeclined = ["m1"]
  const row = makeRow("n1", { declined: inputDeclined, takenAt: 500, takenBy: "m1" })
  const first = await store.insert(row)
  assert.ok(first)
  inputDeclined.push("mutated-input")
  first.declined.push("mutated-return")

  const second = await store.insert(makeRow("n2"))
  assert.ok(second)

  const found = await store.find("ada", { ids: ["n1"] })
  assert.deepEqual(found[0]?.declined, ["m1"])
  found[0]?.declined.push("mutated-find")
  assert.deepEqual((await store.find("ada", { ids: ["n1"] }))[0]?.declined, ["m1"])

  const patchDeclined = ["m2"]
  const updated = await store.update("ada", { ids: ["n1", "n2"] }, { declined: patchDeclined, via: undefined, takenAt: null, takenBy: null })
  patchDeclined.push("mutated-patch")
  updated[0]?.declined.push("mutated-updated-0")
  assert.deepEqual(updated[1]?.declined, ["m2"])

  const after = await store.find("ada", { ids: ["n1", "n2"] })
  assert.deepEqual(after[0]?.declined, ["m2"])
  assert.deepEqual(after[1]?.declined, ["m2"])
  assert.equal(after[0]?.takenAt, null)
  assert.equal(after[0]?.takenBy, null)
  assert.equal(after[0]?.status, "sent")

  const projects = ["alpha"]
  await store.hear("ada", { id: "l1", starts: true, until: 2_000, projects })
  projects.push("mutated-input")
  const heard1 = await store.heard("ada", 1_000)
  assert.deepEqual(heard1[0]?.projects, ["alpha"])
  heard1[0]?.projects?.push("mutated-heard")
  const heard2 = await store.heard("ada", 1_000)
  assert.deepEqual(heard2[0]?.projects, ["alpha"])

  await store.hear("ada", { id: "l2", starts: false, until: 2_000 })
  const noProjects = (await store.heard("ada", 1_000)).find((l) => l.id === "l2")
  assert.equal(noProjects?.projects, undefined)
  assert.equal("projects" in (noProjects ?? {}), false)
})

test("memoryStore status indexes preserve parity, deduping, and ascending seq order across transitions", async () => {
  const store = memoryStore()
  const model: Notice[] = []
  const specs: NoticeRow[] = [
    makeRow("n1", { owner: "ada", dropId: "d1", status: "sent", createdAt: 100 }),
    makeRow("n2", { owner: "ada", dropId: "d2", status: "sent", createdAt: 200 }),
    makeRow("n3", { owner: "ada", dropId: "d3", status: "sent", createdAt: 300 }),
    makeRow("n4", { owner: "bob", dropId: "d1", status: "sent", createdAt: 400 }),
    makeRow("n5", { owner: "ada", dropId: "d4", status: "sent", createdAt: 500 }),
    makeRow("n6", { owner: "bob", dropId: "d2", status: "delivered", createdAt: 600, ackedAt: 650 }),
  ]
  for (const row of specs) {
    const stored = await store.insert(row)
    assert.ok(stored)
    model.push(stored)
  }

  const updateBoth = async (owner: string | null, match: Match, patch: Parameters<typeof store.update>[2]) => {
    const actual = await store.update(owner, match, patch)
    const expected: Notice[] = []
    for (const notice of model) {
      if ((owner === null || notice.owner === owner) && matches(notice, match)) {
        if (patch.status !== undefined) notice.status = patch.status
        if (patch.via !== undefined) notice.via = patch.via
        if (patch.ackedAt !== undefined) notice.ackedAt = patch.ackedAt
        expected.push({ ...notice, declined: notice.declined.slice() })
      }
    }
    assert.deepEqual(actual, expected)
  }

  // Transition older notices AFTER newer ones so Set insertion order differs from seq order.
  await updateBoth("ada", { ids: ["n5"] }, { status: "working", ackedAt: 700 })
  await updateBoth("ada", { ids: ["n1"] }, { status: "working", ackedAt: 710 })
  await updateBoth("bob", { ids: ["n4"] }, { status: "working", ackedAt: 720 })
  await updateBoth("ada", { ids: ["n3"] }, { status: "queued", ackedAt: 730 })
  // No-op status transition and non-status update must keep indexes consistent.
  await updateBoth("ada", { ids: ["n1"] }, { status: "working", via: "mac" })
  await updateBoth("ada", { ids: ["n5"] }, { status: "replied", ackedAt: 800 })
  await updateBoth("ada", { ids: ["n2"] }, { status: "working", ackedAt: 810 })

  const queries: Array<[string | null, Match]> = [
    ["ada", { status: [] }],
    [null, { status: [] }],
    ["ada", { status: ["working"] }],
    [null, { status: ["working"] }],
    ["ada", { status: ["working", "queued", "working"] }],
    [null, { status: ["working", "delivered", "queued", "working"] }],
    ["bob", { status: ["working", "delivered"] }],
    ["ada", { status: ["replied"] }],
    ["ada", { status: ["sent"] }],
    ["nobody", { status: ["working"] }],
    [null, { status: ["failed"] }],
  ]
  for (const [owner, match] of queries) {
    const expected = model.filter((n) => (owner === null || n.owner === owner) && matches(n, match))
    const actual = await store.find(owner, match)
    assert.deepEqual(actual, expected)
    for (let i = 1; i < actual.length; i++) {
      assert.ok(actual[i - 1]!.seq < actual[i]!.seq, "results must be in ascending seq order")
    }
  }

  // `unless` with status filter works through byOwnerStatus.
  assert.equal(await store.insert(makeRow("dup-status", { owner: "ada", dropId: "d9" }), [{ status: ["working"] }]), null)
  const allowed = await store.insert(makeRow("ok-status", { owner: "ada", dropId: "d9" }), [{ status: ["failed"] }])
  assert.ok(allowed)
})

test("memoryStore status indexes keep sweep() and feed() exact with thousands of historical notices", async () => {
  const store = memoryStore()
  const now = 10_000_000
  // Populate 3,000 closed historical notices across multiple owners.
  for (let i = 0; i < 3_000; i++) {
    const owner = i % 2 === 0 ? "ada" : "bob"
    const status = i % 3 === 0 ? "replied" : "ended"
    await store.insert(makeRow(`hist-${i}`, { owner, dropId: `hd-${i}`, status, createdAt: 1_000 + i, ackedAt: 2_000 + i }))
  }
  // Add active notices: 2 stale sent, 1 fresh sent for ada, 2 stale working, 1 fresh working.
  await store.insert(makeRow("stale-sent-1", { owner: "ada", dropId: "s1", status: "sent", createdAt: now - 20 * 60_000 }))
  await store.insert(makeRow("stale-sent-2", { owner: "bob", dropId: "s2", status: "sent", createdAt: now - 15 * 60_000 }))
  await store.insert(makeRow("fresh-sent-ada", { owner: "ada", dropId: "s3", status: "sent", createdAt: now - 5_000 }))
  await store.insert(makeRow("stale-work-1", { owner: "ada", dropId: "w1", status: "working", createdAt: now - 4 * 3600_000, ackedAt: now - 3 * 3600_000 }))
  await store.insert(makeRow("stale-work-2", { owner: "bob", dropId: "w2", status: "queued", createdAt: now - 4 * 3600_000, ackedAt: now - 3 * 3600_000 }))
  await store.insert(makeRow("fresh-work", { owner: "ada", dropId: "w3", status: "working", createdAt: now - 10_000, ackedAt: now - 5_000 }))

  const app = createConnectApp({ store, authenticate: () => "ada" })
  const swept = await app.sweep(now)
  assert.deepEqual(swept, { failed: 2, ended: 2 })

  const feedRes = await app.feed(new Request("https://app.test/api/agent/feed?id=mac-1&after=0&wait=0"))
  assert.equal(feedRes.status, 200)
  const payload = v.parse(FeedResponseSchema, await feedRes.json())
  assert.deepEqual(payload.events.map((e) => e.id), ["fresh-sent-ada"])
  assert.deepEqual((await store.find(null, { status: ["working"] })).map((n) => n.id), ["fresh-work"])
  assert.deepEqual((await store.find(null, { status: ["failed"] })).map((n) => n.id), ["stale-sent-1", "stale-sent-2"])
})
