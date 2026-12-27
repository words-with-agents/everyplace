import assert from "node:assert/strict"
import { test } from "node:test"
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
