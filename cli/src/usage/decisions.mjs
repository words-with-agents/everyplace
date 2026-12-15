import { statSync } from "node:fs"
import { join } from "node:path"
import { regularFile } from "../files.mjs"
import { readNew } from "./read.mjs"

const stages = ["delivered", "answered", "resumed", "resolved", "rescued", "duplicate", "missing_context"]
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
    if (!row || Object.keys(row).length !== 4) return
    const { decision, event, stage, at } = row
    if (!digest(decision) || !digest(event) || !stages.includes(stage) || !Number.isSafeInteger(at) || at < 0 || seen.has(event)) return
    seen.add(event)
    const round = rounds.get(decision) ?? {}
    round[stage] = Math.max(at, round[stage] ?? 0)
    rounds.set(decision, round)
  })

  const counts = Object.fromEntries(stages.map(stage => [stage, 0]))
  let awaitingAnswer = 0
  let awaitingResumption = 0
  for (const round of rounds.values()) {
    for (const stage of Object.keys(round)) counts[stage]++
    if (round.resolved !== undefined) continue
    if (round.delivered !== undefined && round.answered === undefined) awaitingAnswer++
    if (round.answered > (round.resumed ?? -1)) awaitingResumption++
  }
  return { ...counts, awaitingAnswer, awaitingResumption }
}
