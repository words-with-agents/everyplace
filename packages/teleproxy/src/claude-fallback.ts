export const claudeModels = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
} as const
export type ClaudeModel = keyof typeof claudeModels
export const fallbackModels = Object.keys(claudeModels) as ClaudeModel[]
export const fallbackClients = ["all", "sdk", "cli"] as const
export const maxFallbackRules = 32

export function modelFamily(model?: string) {
  const normalized = model?.trim().toLowerCase()
  if (!normalized) return
  return normalized.replace(/^claude-/, "").split("-")[0]
}

type Threshold = { appliesTo: typeof fallbackClients[number], remainingPercent: number }
export type ClaudeFallbackRule = Threshold & { from: ClaudeModel, to: ClaudeModel }

function threshold(value: unknown): value is Threshold {
  return typeof value === "object" && !!value && "appliesTo" in value && "remainingPercent" in value
    && fallbackClients.some(client => client === value.appliesTo)
    && typeof value.remainingPercent === "number" && Number.isInteger(value.remainingPercent)
    && value.remainingPercent >= 0 && value.remainingPercent <= 99
}

function rule(value: unknown): value is ClaudeFallbackRule {
  return threshold(value) && Object.keys(value).length === 4 && "from" in value && "to" in value
    && value.from !== value.to && fallbackModels.some(model => model === value.from)
    && fallbackModels.some(model => model === value.to)
}

// The native launcher reads a private JSON file without the server's schema dependencies.
export function fallbackRules(value: unknown): ClaudeFallbackRule[] {
  if (Array.isArray(value)) return value.length <= maxFallbackRules && value.every(rule) ? value : []
  if (threshold(value) && Object.keys(value).length === 2) return [{ ...value, from: "fable", to: "sonnet" }]
  return []
}
