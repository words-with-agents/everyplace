import { statSync } from "node:fs"
import { join } from "node:path"
import { regularFile } from "../files.mjs"
import { readNew } from "./read.mjs"

const stages = ["delivered", "answered", "resumed", "resolved", "superseded", "rescued", "duplicate", "missing_context"]
const stageSet = new Set(stages)
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const cache = new Map()

const emptyReport = () => ({ ...Object.fromEntries(stages.map(stage => [stage, 0])), awaitingAnswer: 0, awaitingResumption: 0 })

/** Adds what a round waits for to the report, or takes it out again with a `delta` of -1. */
function countWaiting(report, { stages: observed, pending }, delta) {
  if (observed.has("resolved") || observed.has("superseded")) return
  if (observed.has("delivered") && !observed.has("answered")) report.awaitingAnswer += delta
  if (pending.size) report.awaitingResumption += delta
}

export function decisionReport(data, workspaceId) {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(workspaceId))
    throw new Error("Pair this computer before reading local decisions.")
  const relative = `usage/${workspaceId}/decisions.jsonl`
  const file = join(data, relative)
  if (!regularFile(data, relative)) {
    cache.delete(file)
    return emptyReport()
  }
  const stat = statSync(file)
  const ino = String(stat.ino)
  const prev = cache.get(file)
  if (prev && prev.ino === ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return { ...prev.report }
  const incremental = prev && prev.ino === ino && stat.size > prev.size
  const seen = incremental ? prev.seen : new Set()
  const rounds = incremental ? prev.rounds : new Map()
  // A failed read must never leave partially updated rounds under the old cursor.
  if (incremental) cache.delete(file)
  const report = incremental ? prev.report : emptyReport()
  const cursor = readNew(file, stat, incremental ? prev.cursor : null, line => {
    let row
    try {
      row = JSON.parse(line)
    } catch {
      return
    }
    if (!row) return
    const { decision, event, stage, at, receipt } = row
    const withReceipt = stage === "answered" || stage === "resumed" || (stage === "superseded" && receipt !== undefined)
    if (Object.keys(row).length !== (withReceipt ? 5 : 4) || (withReceipt && !digest(receipt))) return
    if (!digest(decision) || !digest(event) || !stageSet.has(stage) || !Number.isSafeInteger(at) || at < 0 || seen.has(event)) return
    seen.add(event)
    const round = rounds.get(decision) ?? { stages: new Set(), pending: new Set(), retired: new Set() }
    countWaiting(report, round, -1)
    if (stage === "answered") {
      // A retirement can arrive before its answer.
      if (!round.retired.has(receipt)) round.pending.add(receipt)
    } else if (withReceipt) {
      round.retired.add(receipt)
      round.pending.delete(receipt)
    }
    if ((stage !== "superseded" || !withReceipt) && !round.stages.has(stage)) {
      round.stages.add(stage)
      report[stage]++
    }
    countWaiting(report, round, 1)
    rounds.set(decision, round)
  }, {
    onReset() {
      seen.clear()
      rounds.clear()
      Object.assign(report, emptyReport())
    },
  })
  if (cache.size > 64) cache.clear()
  cache.set(file, { ino, size: stat.size, mtimeMs: stat.mtimeMs, cursor: cursor ?? prev?.cursor ?? null, seen, rounds, report })
  return { ...report }
}
