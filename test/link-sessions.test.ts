import assert from "node:assert/strict"
import { test } from "node:test"
import { computerLinks, mergeSessions, sessionsOf, type ActivityList } from "../app/utils/link-sessions.ts"

const row = (id: string, updatedAt = 1) => ({ id, agent: "claude", startedAt: 0, updatedAt, status: "running" as const })
const list = (computers: string[], ...ids: string[]): ActivityList => ({ computers, sessions: ids.map(id => row(id)), checkedAt: 0 })

test("sessions map to the workspace computers the answer is paired as, and to no others", () => {
  const rows = sessionsOf(list(["mc_a", "mc_other"], "s1", "s2"), new Set(["mc_a", "mc_b"]))
  assert.deepEqual(rows.map(s => `${s.machineId}:${s.id}`), ["mc_a:s1", "mc_a:s2"])
  assert.deepEqual(sessionsOf(list(["mc_x"], "s1"), new Set(["mc_a"])), [])
})

test("a session reported twice keeps its newest row", () => {
  const merged = mergeSessions([
    [{ ...row("s1", 1), machineId: "mc_a" }],
    [{ ...row("s1", 5), machineId: "mc_a" }, { ...row("s1", 2), machineId: "mc_b" }],
  ])
  assert.equal(merged.length, 2)
  assert.equal(merged.find(s => s.machineId === "mc_a")!.updatedAt, 5)
})

test("each computer is live, offline or unpaired in this browser", () => {
  const links = computerLinks(["mc_a", "mc_b", "mc_c"], [
    { computers: ["mc_a"], open: true },
    { computers: ["mc_b"], open: false },
  ])
  assert.deepEqual([...links], [["mc_a", "live"], ["mc_b", "offline"], ["mc_c", "unpaired"]])
})
