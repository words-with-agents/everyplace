import assert from "node:assert/strict"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { plannedInput, validUse } from "../cli/src/gateway-plan.mjs"

const cursor = { from: 0, select: "/structuredContent/nextCursor" }

test("a plan may only select from earlier reads into new top-level fields", () => {
  assert.equal(validUse(undefined, 0), true)
  assert.equal(validUse({ cursor }, 1), true)
  assert.equal(validUse({ id: { from: 1, select: "/structuredContent/items/0/id" } }, 2, { page: "x" }), true)
  for (const [value, position, input] of [
    [{ cursor }, 0], [{ cursor: { ...cursor, from: 1 } }, 1], [{ cursor: { ...cursor, from: -1 } }, 1],
    [{ cursor: { ...cursor, from: 0.5 } }, 1], [{ cursor: { ...cursor, from: "0" } }, 1],
    [{}, 1], [[], 1], [{ cursor: "0" }, 1], [{ cursor: { ...cursor, code: "x" } }, 1],
    [{ cursor: { from: 0 } }, 1], [{ cursor: { ...cursor, select: "structuredContent" } }, 1],
    [{ cursor: { ...cursor, select: "/a~2" } }, 1], [{ cursor: { ...cursor, select: "/" + "a".repeat(256) } }, 1],
    [{ __proto__: cursor }, 1], [{ "a.b": cursor }, 1], [{ "1st": cursor }, 1],
    [{ cursor }, 1, { cursor: "static" }], [Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["f" + i, cursor])), 1],
  ] as [unknown, number, object?][]) assert.equal(validUse(value, position, input), false, JSON.stringify(value))
})

test("selected values must be single values present in the earlier result", () => {
  const results = [{ structuredContent: { nextCursor: "c2", items: [{ id: 7 }], done: false, "a/b": "slash", empty: "", nested: {} } }]
  const plan = (select: string) => plannedInput({ input: { q: "x" }, use: { v: { from: 0, select } } }, results)
  assert.deepEqual(plannedInput({ input: { q: "x" } }, results), { q: "x" })
  assert.deepEqual(plannedInput({}, results), {})
  assert.deepEqual(plan("/structuredContent/nextCursor"), { q: "x", v: "c2" })
  assert.deepEqual(plan("/structuredContent/items/0/id"), { q: "x", v: 7 })
  assert.deepEqual(plan("/structuredContent/done"), { q: "x", v: false })
  assert.deepEqual(plan("/structuredContent/a~1b"), { q: "x", v: "slash" })
  for (const select of ["/structuredContent/missing", "/structuredContent/nested", "/structuredContent/items",
    "/structuredContent/empty", "/structuredContent/items/01/id", "/structuredContent/items/length",
    "/structuredContent/constructor", "/structuredContent/nextCursor/length"]) assert.equal(plan(select), undefined, select)
  const long = [{ structuredContent: { next: "x".repeat(1025) } }]
  assert.equal(plannedInput({ use: { v: { from: 0, select: "/structuredContent/next" } } }, long), undefined)
})
