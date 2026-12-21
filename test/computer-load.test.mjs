import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { computerLoad } from "../cli/src/load.mjs"

const HOUR = 3_600_000
const start = 500_000 * HOUR + 59 * 60_000

function reader(t) {
  const data = mkdtempSync(join(tmpdir(), "everyplace-load-"))
  t.after(() => rmSync(data, { recursive: true }))
  return { data, read: (cpu, memoryFree, now = start) => computerLoad(data, memoryFree, { cpu, now }) }
}

test("reports the current CPU with the peaks of the day", t => {
  const { data, read } = reader(t)
  read(20, 900)
  read(80, 700)
  assert.deepEqual(read(35, 800), { cpu: 35, cpuPeak: 80, memoryFreeLow: 700 })
  assert.equal(JSON.parse(readFileSync(join(data, "load.json"), "utf8")).length, 1)
})

test("a peak stays for a full 24 hours and then leaves", t => {
  const { data, read } = reader(t)
  read(95, 100)
  assert.deepEqual(read(10, 900, start + 24 * HOUR), { cpu: 10, cpuPeak: 95, memoryFreeLow: 100 })
  assert.deepEqual(read(10, 900, start + 25 * HOUR), { cpu: 10, cpuPeak: 10, memoryFreeLow: 900 })
  assert.equal(JSON.parse(readFileSync(join(data, "load.json"), "utf8")).length, 2)
})

test("a sync without a CPU reading keeps the peak, and a broken file starts over", t => {
  const { data, read } = reader(t)
  assert.deepEqual(read(null, 500), { cpu: null, cpuPeak: null, memoryFreeLow: 500 })
  read(60, 500)
  assert.deepEqual(read(null, 400), { cpu: null, cpuPeak: 60, memoryFreeLow: 400 })
  writeFileSync(join(data, "load.json"), "{")
  assert.deepEqual(read(10, 900), { cpu: 10, cpuPeak: 10, memoryFreeLow: 900 })
})
