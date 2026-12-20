import * as v from "valibot"

export const families = ["astra", "sol", "terra", "luna"] as const
export const efforts = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const
export const verbosities = ["low", "medium", "high"] as const
export const ModelId = v.pipe(v.string(), v.regex(/^gpt-[a-z0-9][a-z0-9.-]{0,62}$/))
const tokens = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10_000_000))
const fields = {
  contextWindow: v.optional(tokens),
  autoCompact: v.optional(tokens),
  toolOutput: v.optional(tokens),
  reasoning: v.optional(v.picklist(efforts)),
  verbosity: v.optional(v.picklist(verbosities)),
}
export const maxAutoCompact = (window: number) => Math.floor(window * 0.9)
export const ModelDefaults = v.pipe(
  v.strictObject(fields),
  v.check(value => Object.keys(value).length > 0, "Fill in at least one setting."),
  v.check(({ contextWindow, autoCompact }) => !contextWindow || !autoCompact || autoCompact <= maxAutoCompact(contextWindow),
    "Auto-compaction must be at or below 90% of the context window."),
)
export type Defaults = v.InferOutput<typeof ModelDefaults>
export const ModelTarget = v.union([v.picklist(families), ModelId])
export interface ModelRule {
  machineId: string | null
  target: string
  defaults: Defaults | null
}

export function deviceRules(rules: ModelRule[], machineId: string) {
  const selected = new Map<string, Defaults | null>()
  for (const id of [null, machineId]) {
    for (const rule of rules) if (rule.machineId === id) selected.set(rule.target, rule.defaults)
  }
  return Object.fromEntries(selected)
}

export function codexPickerFamily(slug: string) {
  return slug.replace(/^gpt-(?:\d+(?:\.\d+)*(?:-|$))?/, "") || "GPT"
}

export function modelRuleFor(rules: Record<string, Defaults | null>, slug: string) {
  const key = Object.hasOwn(rules, slug) ? slug : slug.split("-").at(-1)!
  return Object.hasOwn(rules, key) ? rules[key] : undefined
}

export const ReportedModel = v.strictObject({
  ...fields, slug: ModelId, usableTokens: v.optional(tokens),
  reasoning: v.optional(v.picklist([...efforts, "none", "persistent"])),
})
export const maxReportedModels = 64
export const ModelReport = v.strictObject({
  status: v.picklist(["off", "applied", "missing", "conflict", "unavailable", "unsupported"]),
  models: v.pipe(v.array(ReportedModel), v.maxLength(maxReportedModels)),
  unmatchedTargets: v.optional(v.pipe(v.array(ModelTarget), v.maxLength(128))),
  incompatibleModels: v.optional(v.pipe(v.array(ModelId), v.maxLength(maxReportedModels))),
})
export type ModelStatus = v.InferOutput<typeof ModelReport>
