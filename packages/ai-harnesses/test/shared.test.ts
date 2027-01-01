import { expect, test } from "vitest"
import { detachedSuffix, object } from "../src/shared.js"

test("object returns the input object directly without cloning", () => {
  const frame = { type: "message.part.delta", delta: "hi" }
  expect(object(frame)).toBe(frame)

  const error = Object.assign(new Error("boom"), { code: "ENOENT" })
  const view = object(error)
  expect(view).toBe(error)
  expect(view.code).toBe("ENOENT")
  expect(view.message).toBe("boom")
})

test("object returns a shared frozen empty object for non-objects and arrays", () => {
  const empty = object(null)
  expect(empty).toEqual({})
  expect(Object.isFrozen(empty)).toBe(true)

  for (const value of [undefined, false, true, 0, 42, "", "text", Symbol("x"), [], [1, 2]]) {
    expect(object(value)).toBe(empty)
  }

  expect(() => {
    empty.mutated = true
  }).toThrow(TypeError)
})

test("detachedSuffix matches slice around its limits and for any UTF-16 text", () => {
  const suffixes = ["", "a", "é", "é🔔".repeat(10), "\ud800", "\udc00\ud800", "\udc00 after a split pair", "i".repeat(1023), "i".repeat(1024), "🔔".repeat(600), "é".repeat(8192), "i".repeat(8193)]
  for (const length of [0, 1, 1023, 1024, 8183, 8184, 8192, 65_535, 65_536, 100_000]) {
    for (const suffix of suffixes) {
      const value = "x".repeat(length) + suffix
      expect(detachedSuffix(value, length) === suffix).toBe(true)
      expect(detachedSuffix(value, 0) === value).toBe(true)
      expect(detachedSuffix(value, value.length + 1)).toBe("")
    }
  }
  // A snapshot can grow in the middle of a surrogate pair.
  const split = "x".repeat(20_000) + "🔔!"
  expect(detachedSuffix(split, 20_001) === "\udd14!").toBe(true)
})
