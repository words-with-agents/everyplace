import assert from "node:assert/strict"
import { test } from "node:test"
import type { ComputerSession } from "../shared/computer-activity.ts"
import { sessionHistory, sessionTrack } from "../app/utils/computer-sessions.ts"

const now = Date.parse("2026-03-01T01:00Z")
const hour = 3_600_000
function session(start: number, end: number, agent = "codex"): ComputerSession {
  return { id: String(start), machineId: "mc_a", agent, status: "done", startedAt: now - start * hour, updatedAt: now - end * hour }
}

test("weekly counts use the last activity day in UTC, including empty days and agents across midnight", () => {
  const rows = [session(1, 0), session(3, 0, "claude"), session(4, 2), session(7 * 24, 7 * 24)]
  const { count, days, agents, peak } = sessionHistory(rows, 7, now)
  assert.equal(count, 3)
  assert.equal(peak, 2)
  assert.equal(agents.get("codex"), 2)
  assert.deepEqual(days.map(d => d.count), [0, 0, 0, 0, 0, 1, 2])
  assert.equal(days[6]!.agents.get("claude"), 1)
  assert.equal(days[6]!.day, "2026-03-01")
  assert.equal(sessionHistory(rows, 30, now).count, 4)
})

test("a session resumed today counts once even when it started over 30 days ago", () => {
  const resumed = session(31 * 24, 0)
  const { count, days } = sessionHistory([resumed, session(32 * 24, 31 * 24)], 30, now)
  assert.equal(count, 1)
  assert.equal(days.at(-1)!.count, 1)
  assert.equal(days.at(-1)!.agents.get("codex"), 1)
})

test("timeline clips at 24 hours, separates overlaps and reuses a free lane", () => {
  const running = { ...session(18, 12), status: "running" as const }
  const { bars, lanes } = sessionTrack([session(0, 0), running, session(26, 12), session(60, 25), session(12, 6)], now)
  assert.equal(lanes, 2)
  assert.deepEqual(bars.map(({ left, width, lane }) => [left, width, lane]), [
    [0, 50, 0], [25, 75, 1], [50, 25, 0], [99, 1, 0],
  ])
})

test("session starts use Monday-first UTC hours and shares count resumed sessions on each computer", () => {
  const rows = [session(1, 0), session(3, 0), { ...session(1, 0), machineId: "mc_b" }, session(8 * 24, 0, "claude")]
  const { computers, starts, busiest } = sessionHistory(rows, 7, now)
  assert.deepEqual([...computers.get("codex")!], [["mc_a", 2], ["mc_b", 1]])
  assert.equal(computers.get("claude")?.get("mc_a"), 1)
  assert.equal(starts[5]![22], 1)
  assert.equal(starts[6]![0], 2)
  assert.equal(busiest, 2)
  assert.equal(starts.flat().reduce((sum, n) => sum + n), 3)
})
