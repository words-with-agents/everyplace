import { statSync } from "node:fs"
import { join } from "node:path"
import { regularFile } from "../files.mjs"
import { readNew } from "./read.mjs"

const stages = ["delivered", "answered", "resumed", "resolved", "superseded", "rescued", "duplicate", "missing_context"]
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

export const decisionTool = {
  name: "get_decisions",
  description: "Count deferred decision rounds by observed stage, including outstanding answers and resumptions, in this workspace's local log.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

export function decisionReport(data, workspaceId) {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(workspaceId))
    throw new Error("Pair this computer before reading local decisions.")
  const relative = `usage/${workspaceId}/decisions.jsonl`
  const file = join(data, relative)
  const seen = new Set()
  const rounds = new Map()
  if (regularFile(data, relative)) readNew(file, statSync(file), null, line => {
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
    if (!digest(decision) || !digest(event) || !stages.includes(stage) || !Number.isSafeInteger(at) || at < 0 || seen.has(event)) return
    seen.add(event)
    const round = rounds.get(decision) ?? { stages: new Set(), answers: new Set(), retired: new Set() }
    if (stage === "answered") round.answers.add(receipt)
    else if (withReceipt) round.retired.add(receipt)
    if (stage !== "superseded" || !withReceipt) round.stages.add(stage)
    rounds.set(decision, round)
  })

  const counts = Object.fromEntries(stages.map(stage => [stage, 0]))
  let awaitingAnswer = 0
  let awaitingResumption = 0
  for (const { stages, answers, retired } of rounds.values()) {
    for (const stage of stages) counts[stage]++
    if (stages.has("resolved") || stages.has("superseded")) continue
    if (stages.has("delivered") && !answers.size) awaitingAnswer++
    if (!answers.isSubsetOf(retired)) awaitingResumption++
  }
  return { ...counts, awaitingAnswer, awaitingResumption }
}
