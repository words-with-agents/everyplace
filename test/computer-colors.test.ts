import assert from "node:assert/strict"
import { test } from "node:test"
import { computerColors } from "../app/utils/computer.ts"

const machines = (["tide", "mini", "tower", "server", null, null] as const).map((icon, i) => ({ id: "mc_" + i, icon }))

test("every computer gets its own color, even with the same picture", () => {
  assert.equal(new Set(computerColors(machines).values()).size, machines.length)
})

test("adding a computer keeps the colors of the others", () => {
  const before = computerColors(machines)
  const after = computerColors([...machines, { id: "mc_new", icon: "tide" }])
  for (const [id, color] of before) assert.equal(after.get(id), color)
})

test("a computer keeps its picture's color while no other uses it", () => {
  assert.equal(computerColors([machines[2]!]).get("mc_2"), computerColors(machines).get("mc_2"))
})
