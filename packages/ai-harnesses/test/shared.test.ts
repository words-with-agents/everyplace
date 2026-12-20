import { expect, test } from "vitest"
import { object } from "../src/shared.js"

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
