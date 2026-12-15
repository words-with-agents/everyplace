import { statSync } from "node:fs"
import { join } from "node:path"
import { regularFile } from "../files.mjs"
import { readNew } from "./read.mjs"

const stages = ["delivered", "answered", "resumed", "resolved", "superseded", "rescued", "duplicate", "missing_context"]
const stageSet = new Set(stages)
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const cache = new Map()

export const decisionTool = {
  name: "get_decisions",
  description: "Count deferred decision rounds by observed stage, including outstanding answers and resumptions, in this workspace's local log.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

function summarize(rounds) {
  const counts = Object.fromEntries(stages.map(stage => [stage, 0]))
  let awaitingAnswer = 0
  let awaitingResumption = 0
  for (const { stages: observed, answers, retired } of rounds.values()) {
    for (const stage of observed) counts[stage]++
    if (observed.has("resolved") || observed.has("superseded")) continue
    if (observed.has("delivered") && !answers.size) awaitingAnswer++
    if (!answers.isSubsetOf(retired)) awaitingResumption++
  }
  return { ...counts, awaitingAnswer, awaitingResumption }
}

export function decisionReport(data, workspaceId) {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(workspaceId))
    throw new Error("Pair this computer before reading local decisions.")
  const relative = `usage/${workspaceId}/decisions.jsonl`
  const file = join(data, relative)
  if (!regularFile(data, relative)) {
    cache.delete(file)
    return summarize(new Map())
  }
  const stat = statSync(file)
  const ino = String(stat.ino)
  const prev = cache.get(file)
  if (prev && prev.ino === ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return { ...prev.report }
  const incremental = prev && prev.ino === ino && stat.size > prev.size
  const seen = incremental ? prev.seen : new Set()
  const rounds = incremental ? prev.rounds : new Map()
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
    const round = rounds.get(decision) ?? { stages: new Set(), answers: new Set(), retired: new Set() }
    if (stage === "answered") round.answers.add(receipt)
    else if (withReceipt) round.retired.add(receipt)
    if (stage !== "superseded" || !withReceipt) round.stages.add(stage)
    rounds.set(decision, round)
  }, {
    onReset() {
      seen.clear()
      rounds.clear()
    },
  })
  const report = summarize(rounds)
  if (cache.size > 64) cache.clear()
  cache.set(file, { ino, size: stat.size, mtimeMs: stat.mtimeMs, cursor: cursor ?? prev?.cursor ?? null, seen, rounds, report })
  return { ...report }
}
