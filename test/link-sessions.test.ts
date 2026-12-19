import assert from "node:assert/strict"
import { test } from "node:test"
import { actionsOf, computerLinks, jobsOf, mergeActions, mergeJobs, mergeSessions, sessionsOf, type ActionsAnswer, type ActivityList, type JobsAnswer } from "../app/utils/link-sessions.ts"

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

const report = (reportedAt: number) => ({ reportedAt, liveCount: 0, queue: [], recent: [], days: [], projects: [] })

test("a jobs report maps to its workspace computers, none without fleetjobs, and the newest report wins", () => {
  const ids = new Set(["mc_a", "mc_b"])
  const answer = (computers: string[], at: number | null): JobsAnswer => ({ computers, report: at === null ? null : report(at) })
  assert.deepEqual(jobsOf(answer(["mc_a", "mc_other"], 3), ids).map(r => r.machineId), ["mc_a"])
  assert.deepEqual(jobsOf(answer(["mc_a"], null), ids), [])
  const merged = mergeJobs([jobsOf(answer(["mc_a"], 3), ids), jobsOf(answer(["mc_a"], 7), ids)])
  assert.deepEqual(merged.map(r => [r.machineId, r.reportedAt]), [["mc_a", 7]])
})

test("actions from every computer merge newest first without duplicates", () => {
  const action = (id: string, at: number) => ({ id, at, kind: "revive", actor: "recovery", subjectKind: "thread", subject: "x", outcome: "ok" })
  const answer = (computers: string[], ...actions: ReturnType<typeof action>[]): ActionsAnswer => ({ computers, actions, more: false, checkedAt: 0 })
  const ids = new Set(["mc_a", "mc_b"])
  const merged = mergeActions([
    actionsOf(answer(["mc_a"], action("a2", 20), action("a1", 10)), ids),
    actionsOf(answer(["mc_b", "mc_other"], action("b1", 15)), ids),
    actionsOf(answer(["mc_a"], action("a2", 20)), ids),
  ])
  assert.deepEqual(merged.map(a => `${a.machineId}:${a.id}`), ["mc_a:a2", "mc_b:b1", "mc_a:a1"])
})
