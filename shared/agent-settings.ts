// The settings a profile in agent-settings.json may change and the values each accepts.
// The CLI checks them when it applies a profile, and the agent MCP before it saves an edit.
type Check = (value: unknown) => boolean
export type SettingsAgent = "codex" | "claude"

const choice = (...choices: string[]): Check => value => choices.includes(value as string)
const limit: Check = n => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= 2_000_000
const effort = choice("minimal", "low", "medium", "high", "xhigh")
const model: Check = value => typeof value === "string" && /^[\w.-]{1,80}$/.test(value)
const bool: Check = value => typeof value === "boolean"

// Other enrolled scalars (including provider, proxy URL and retention) are assertions only.
export const pinned: Record<SettingsAgent | "env", string[]> = {
  codex: ["model_provider", "suppress_unstable_features_warning"],
  claude: ["cleanupPeriodDays", "disableClaudeAiConnectors", "switchModelsOnFlag"],
  env: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"],
}
export const editable: Record<SettingsAgent | "env", Record<string, Check>> = {
  codex: {
    model, model_reasoning_effort: effort, plan_mode_reasoning_effort: effort,
    model_auto_compact_token_limit: limit, model_context_window: limit, tool_output_token_limit: limit,
    model_verbosity: choice("low", "medium", "high"), personality: choice("friendly", "pragmatic", "none"),
    service_tier: choice("default", "fast", "flex"),
  },
  claude: {
    theme: choice("dark", "light", "dark-daltonized", "light-daltonized"), awaySummaryEnabled: bool,
    autoCompactWindow: limit, promptCacheTtl: choice("5m", "1h"), subagentPromptCacheTtl: choice("5m", "1h"),
    disableBundledSkills: bool, syncClaudeAiSkills: bool,
  },
  env: { ANTHROPIC_SMALL_FAST_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model },
}

export type SettingChange = { profile: string; agent: SettingsAgent; key: string; value: string | number | boolean } | { days: number }

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const names = (value: object) => Object.keys(value).join(", ")

/**
 * Sets one value in the text of agent-settings.json. A computer stops applying a profile whose set of settings changed,
 * so the history minimum lives outside individual profiles. Claude's env settings are addressed by their name alone.
 */
export function setSetting(text: string, change: SettingChange): { text: string; from: unknown } | { refused: string } {
  let profiles: unknown
  try {
    profiles = JSON.parse(text)
  } catch {
    return { refused: "The saved settings are not valid JSON. The owner fixes them under Scripts in Everyplace." }
  }
  if ("days" in change) {
    if (!record(profiles)) return { refused: "Expected a settings file with computer profiles." }
    const from = profiles._historyDays ?? null
    if (from !== null && (typeof from !== "number" || !Number.isSafeInteger(from) || from > change.days))
      return { refused: "The history minimum can only increase. Check _historyDays under Scripts." }
    if (from === change.days) return { text, from }
    profiles._historyDays = change.days
    return { from, text: JSON.stringify(profiles, null, 2) + (text.endsWith("\n") ? "\n" : "") }
  }
  const { profile, agent, key, value } = change
  if (!record(profiles) || !Object.hasOwn(profiles, profile) || !record(profiles[profile]))
    return { refused: `No settings profile named ${profile}. Profiles: ${record(profiles) ? names(profiles) : "none"}.` }
  const env = agent === "claude" && Object.hasOwn(editable.env, key)
  const accepts = env ? editable.env[key] : Object.hasOwn(editable[agent], key) ? editable[agent][key] : undefined
  if (!accepts) return { refused: `Agents cannot change ${key}. For ${agent} they can change: ${names({ ...editable[agent], ...agent === "claude" && editable.env })}.` }
  const section = profiles[profile][agent]
  const values = env && record(section) ? section.env : section
  if (!record(values) || !Object.hasOwn(values, key))
    return { refused: `Profile ${profile} does not set ${key} for ${agent}, and a computer stops applying a profile that gains a setting. The owner adds it under Scripts in Everyplace and enables the profile again on that computer.` }
  if (typeof value !== typeof values[key] || !accepts(value)) return { refused: `${JSON.stringify(value)} is not a value ${key} accepts. It is ${JSON.stringify(values[key])} now.` }
  const from = values[key]
  values[key] = value
  return { from, text: JSON.stringify(profiles, null, 2) + (text.endsWith("\n") ? "\n" : "") }
}
