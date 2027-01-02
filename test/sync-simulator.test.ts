import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { test } from "node:test"

// The simulator replaces the clock and the file system of its process, so each world has its own.
const world = async (seed: string) => {
  const args = ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("simulator/run.ts", import.meta.url)), "--seed", seed, "--days", "20"]
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: fileURLToPath(new URL("..", import.meta.url)) })
  return JSON.parse(stdout) as { trace: string, count: Record<string, number> }
}

test("ten simulated computers keep every promise of sync for 20 days, the same way each time", async () => {
  const [one, two, again] = await Promise.all(["4", "5", "4"].map(world))
  assert.equal(one!.trace, again!.trace)
  assert.notEqual(one!.trace, two!.trace)
  for (const event of ["crash", "disk full", "removed", "unpaired", "clock jump", "request cut", "request twice", "edit"]) assert.ok(one!.count[event] || two!.count[event], event)
})
